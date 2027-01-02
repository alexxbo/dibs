import { spawn, spawnSync } from 'node:child_process';
import { closeSync, existsSync, openSync, renameSync } from 'node:fs';
import { setTimeout as sleep } from 'node:timers/promises';
import { MachineError } from './errors.ts';
import { ENDING_MS, listeningPorts, run, runUntil, type Platform } from './devices.ts';
import { pause } from './interrupt.ts';
import { killGroup } from './pools.ts';
import { loadedState, startMode, stateName, type Mode } from './saved.ts';

// A device dibs boots or shuts down. `key` is what the platform tool takes: the simulator udid or the AVD name.
// `resume`: a boot an earlier call started and that may still be going on; it is waited for, not started again.
// `restart`: an emulator left running by its last holder, or one --saved must start from its state; it is ended first and started again on the same console port.
export type BootTarget = { resource: string; platform: Platform; key: string; serial: string | null; port: number | null; resume?: boolean; restart?: boolean };

// Console ports of emulators: even, and the adb port is the console port + 1 (Android emulator documentation).
export const CONSOLE_PORTS = { from: 5554, to: 5682 };

// The emulator process dibs started. It leads a process group of its own; there is no `pid` when it could not start.
export type EmulatorProcess = { pid?: number; exited: () => boolean; kill: () => void };

export type BootIo = {
  tool: (tool: string, cmd: string, args: string[], okStatuses: number[], limitMs: number) => string;
  // The same for a tool that can take minutes: `stop` ends it.
  slowTool: (tool: string, cmd: string, args: string[], okStatuses: number[], limitMs: number) => Promise<string>;
  // Starts an emulator that outlives this process; `exited` is true once it has ended, `kill` ends the process dibs started.
  // Its output goes to a new file at `logPath`: loadedState takes everything in there as said by this start.
  startEmulator: (args: string[], logPath: string) => EmulatorProcess;
  sleep: (ms: number) => Promise<void>; // rejects when `stop` aborts
  nap: (ms: number) => Promise<unknown>; // not ended by `stop`: for the shutdown that follows an abort
  block: (ms: number) => void; // for the waits that cannot be awaited
  stop: AbortSignal; // aborted by a signal to dibs
  now: () => number;
  aqua: boolean;
  emulatorBin: string;
};

// `launchctl managername` is Aqua inside a logged-in graphical session; over ssh or from a launchd daemon it is
// Background or System, and an emulator window cannot open there.
export const inAquaSession = (): boolean => spawnSync('launchctl', ['managername'], { encoding: 'utf8' }).stdout?.trim() === 'Aqua';

export function realBootIo(emulatorBin: string, stop: AbortSignal): BootIo {
  return {
    // In a group of its own: a second Ctrl-C would end the simctl or adb that shuts a device down after the first.
    tool: (tool, cmd, args, ok, limitMs) => run(tool, cmd, args, ok, limitMs, Infinity, true),
    slowTool: (tool, cmd, args, ok, limitMs) => runUntil(tool, cmd, args, ok, limitMs, stop),
    startEmulator: (args, logPath) => {
      if (existsSync(logPath)) renameSync(logPath, `${logPath}.1`);
      const fd = openSync(logPath, 'a', 0o600);
      let exited = false;
      const child = spawn(emulatorBin, args, { detached: true, stdio: ['ignore', fd, fd] });
      closeSync(fd);
      child.on('exit', () => (exited = true));
      child.on('error', () => (exited = true));
      child.unref();
      return {
        pid: child.pid,
        exited: () => exited,
        kill: () => {
          try {
            process.kill(-child.pid!, 'SIGTERM'); // the emulator launcher starts the qemu process in its group
          } catch {
            // already gone
          }
        },
      };
    },
    sleep: (ms) => pause(ms, stop),
    nap: (ms) => sleep(ms),
    block: (ms) => void Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms),
    stop,
    now: Date.now,
    aqua: inAquaSession(),
    emulatorBin,
  };
}

// The first even console port whose adb port is free too, skipping ports a listener holds and ports of emulators dibs
// is starting (a booting emulator does not listen yet).
export function freeConsolePort(listening: Set<number>, claimed: Set<number>): number | null {
  for (let p = CONSOLE_PORTS.from; p <= CONSOLE_PORTS.to; p += 2) {
    if (![p, p + 1].some((x) => listening.has(x) || claimed.has(x))) return p;
  }
  return null;
}

const failed = (what: string, detail: unknown) => new MachineError('boot-failed', what, detail);
export const avdNameOf = (io: BootIo, serial: string, limitMs: number) => io.tool('adb', 'adb', ['-s', serial, 'emu', 'avd', 'name'], [0], limitMs).split('\n')[0]?.trim();

// Boots one device and returns when it is ready. A failure leaves whatever started running: the caller decides whether another call
// still waits for the device and ends it otherwise. `started` gets the emulator process once it runs.
export async function bootDevice(
  t: BootTarget, io: BootIo,
  // `saved`: start from the state `dibs save` wrote for this way of starting, and be ready only once it has loaded.
  o: { headless: boolean; timeoutSec: number; logPath: string; saved?: Mode; started?: (proc: EmulatorProcess) => void },
): Promise<void> {
  const limitMs = o.timeoutSec * 1000;
  if (t.platform === 'ios') {
    // 149: already booted (another call raced us): the next step waits for it all the same.
    try {
      if (!t.resume) await io.slowTool('simctl', 'xcrun', ['simctl', 'boot', t.key], [0, 149], limitMs);
      await io.slowTool('simctl', 'xcrun', ['simctl', 'bootstatus', t.key, '-b'], [0], limitMs);
    } catch (e) {
      throw failed(`${t.resource} did not boot: ${(e as Error).message}`, { resource: t.resource });
    }
    return;
  }
  const serial = t.serial!;
  // Without a window outside a graphical session; -no-snapshot-save keeps a killed session from becoming the next start.
  const headless = startMode(o.headless, io.aqua) === 'headless';
  const proc = t.resume
    ? null
    : io.startEmulator(
        [
          '-avd', t.key, '-port', String(t.port), '-no-snapshot-save',
          ...(headless ? ['-no-window', '-gpu', 'swiftshader_indirect'] : []),
          // Without -force-snapshot-load a state that does not load gives an ordinary start, with everything that came after the save.
          ...(o.saved ? ['-snapshot', stateName(o.saved), '-force-snapshot-load'] : []),
        ],
        o.logPath,
      );
  if (proc) o.started?.(proc);
  const deadline = io.now() + limitMs;
  let unconfirmed = false; // booted, but the log does not say that the saved state loaded
  for (;;) {
    const hint = o.saved ? '; an emulator deletes a saved state it cannot load, so run dibs save again' : '';
    if (proc?.exited()) throw failed(`the emulator of ${t.resource} exited before it booted${hint}; see ${o.logPath}`, { resource: t.resource, log: o.logPath });
    if (io.now() >= deadline) {
      const why = unconfirmed ? 'booted, but did not confirm that its saved state loaded' : 'did not boot';
      throw failed(`${t.resource} ${why} within ${o.timeoutSec}s; see ${o.logPath}`, { resource: t.resource, log: o.logPath });
    }
    try {
      const booted = io.tool('adb', 'adb', ['-s', serial, 'shell', 'getprop', 'sys.boot_completed'], [0], 5000).trim() === '1';
      unconfirmed = booted && !!o.saved && !loadedState(o.logPath, o.saved);
      if (booted && !unconfirmed) break;
    } catch (e) {
      if (!(e instanceof MachineError)) throw e; // adb answers an error while the emulator has not registered yet
    }
    await io.sleep(2000);
  }
  // A console port can be taken by another emulator between the probe and our start: never record a serial that is not ours.
  const name = avdNameOf(io, serial, 5000);
  if (name !== t.key) throw failed(`${serial} is "${name}", not ${t.key}`, { resource: t.resource, serial });
}

// `adb emu kill` answers before the emulator has ended, and until then neither its AVD nor its console port can be started again.
// What still speaks against its end, or null once it is gone. A probe that cannot answer is "not known to be gone".
export function notGone(t: BootTarget, io: BootIo): string | null {
  try {
    if (io.tool('adb', 'adb', ['devices'], [0], 5000).split('\n').some((l) => l.split('\t')[0] === t.serial)) return 'adb still lists it';
    const ports = listeningPorts(undefined, io.tool);
    const held = [t.port!, t.port! + 1].find((p) => ports.has(p));
    return held === undefined ? null : `port ${held} is still in use`;
  } catch (e) {
    if (!(e instanceof MachineError)) throw e;
    return e.message;
  }
}

export type ShutdownResult = { resource: string; ok: boolean; error?: string };

// How long a device may take to shut down. A real emulator ends 1 to 2 s after its kill, but one held to background priority, as on a
// loaded machine, after 11 s (2026-12-25).
export const SHUTDOWN_SEC = 60;

// Waits until an emulator is gone after its shutdownDevice, which sends no kill to one that adb does not list. It blocks, as the kill
// does: the reap before each attempt of a take cannot await.
export function waitUntilGone(t: BootTarget, io: BootIo, deadline: number): ShutdownResult {
  for (let why; (why = notGone(t, io)) !== null; io.block(100)) {
    if (io.now() >= deadline) return { resource: t.resource, ok: false, error: `${t.serial} was not seen to end: ${why}` };
  }
  return { resource: t.resource, ok: true };
}

// Shuts down a device dibs booted. An emulator is killed by its recorded serial only after that serial still answers
// with the recorded AVD name: a serial may have been reused by an emulator of someone else.
export function shutdownDevice(t: BootTarget, io: BootIo, timeoutSec = SHUTDOWN_SEC): ShutdownResult {
  const limitMs = timeoutSec * 1000;
  try {
    if (t.platform === 'ios') {
      io.tool('simctl', 'xcrun', ['simctl', 'shutdown', t.key], [0, 164], limitMs); // 164: already shut down
      return { resource: t.resource, ok: true };
    }
  } catch (e) {
    return { resource: t.resource, ok: false, error: (e as Error).message };
  }
  return unkillable(t, io) ?? killEmulator(t, io, limitMs);
}

// The result of a shutdown that needs no kill or may not make one; null when the emulator runs under its serial.
export function unkillable(t: BootTarget, io: BootIo): ShutdownResult | null {
  const serial = t.serial!;
  try {
    const listed = io.tool('adb', 'adb', ['devices'], [0], 5000).split('\n').some((l) => l.split('\t')[0] === serial);
    if (!listed) return { resource: t.resource, ok: true };
    const name = avdNameOf(io, serial, 5000);
    return name === t.key ? null : { resource: t.resource, ok: false, error: `${serial} is now "${name}", not ${t.key}: left running` };
  } catch (e) {
    return { resource: t.resource, ok: false, error: (e as Error).message };
  }
}

// Only for one that `unkillable` has just answered null for.
export function killEmulator(t: BootTarget, io: BootIo, limitMs: number): ShutdownResult {
  try {
    io.tool('adb', 'adb', ['-s', t.serial!, 'emu', 'kill'], [0], limitMs);
    return { resource: t.resource, ok: true };
  } catch (e) {
    return { resource: t.resource, ok: false, error: (e as Error).message };
  }
}

// Ends an emulator dibs started and returns once it has ended. A real one ends 2 s after `adb emu kill` but 16 s after SIGTERM, also
// when the SIGTERM follows the kill, and adb lists it within about a second of its start (2026-12-24). So adb is asked until the
// process has ended, and signals are only for one that adb cannot end. With `byAdb` false that is known already (endableBySerial).
// Without `proc`, for an emulator another call started, there is nothing to signal: one that still runs after ENDING_MS stays.
export async function endEmulator(t: BootTarget, proc: EmulatorProcess | undefined, io: BootIo, byAdb = true): Promise<void> {
  const limit = ENDING_MS / 1000;
  const ended = () => (proc ? proc.exited() : notGone(t, io) === null);
  for (const deadline = io.now() + ENDING_MS; byAdb && !ended() && io.now() < deadline; await io.nap(100)) shutdownDevice(t, io, limit);
  if (proc?.pid) await killGroup(proc.pid, ENDING_MS);
}

// Whether a starting emulator can be left to another call, which has only its serial to end it by. adb may list it a second from now;
// one that has exited, or that adb does not know by then, is no boot to wait for.
export async function endableBySerial(t: BootTarget, proc: EmulatorProcess, io: BootIo): Promise<boolean> {
  for (const deadline = io.now() + ENDING_MS; !proc.exited() && io.now() < deadline; await io.nap(100)) {
    try {
      const name = avdNameOf(io, t.serial!, ENDING_MS);
      if (name) return name === t.key;
    } catch (e) {
      if (!(e instanceof MachineError)) throw e;
    }
  }
  return false;
}
