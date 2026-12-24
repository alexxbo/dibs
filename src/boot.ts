import { spawn, spawnSync } from 'node:child_process';
import { closeSync, openSync } from 'node:fs';
import { setTimeout as sleep } from 'node:timers/promises';
import { MachineError } from './errors.ts';
import { LISTENING_ARGS, parseListening, run, type Platform } from './devices.ts';

// A device dibs boots or shuts down. `key` is what the platform tool takes: the simulator udid or the AVD name.
// `resume`: a boot an earlier call started and that may still be going on; it is waited for, not started again.
// `restart`: an emulator its last holder left running; it is ended first and started again on the same console port.
export type BootTarget = { resource: string; platform: Platform; key: string; serial: string | null; port: number | null; resume?: boolean; restart?: boolean };

// Console ports of emulators: even, and the adb port is the console port + 1 (Android emulator documentation).
export const CONSOLE_PORTS = { from: 5554, to: 5682 };

export type BootIo = {
  tool: (tool: string, cmd: string, args: string[], okStatuses: number[], limitMs: number) => string;
  // Starts an emulator that outlives this process; `exited` is true once it has ended, `kill` ends the process dibs started.
  startEmulator: (args: string[], logPath: string) => { exited: () => boolean; kill: () => void };
  sleep: (ms: number) => Promise<void>;
  now: () => number;
  aqua: boolean;
  emulatorBin: string;
};

// `launchctl managername` is Aqua inside a logged-in graphical session; over ssh or from a launchd daemon it is
// Background or System, and an emulator window cannot open there.
export const inAquaSession = (): boolean => spawnSync('launchctl', ['managername'], { encoding: 'utf8' }).stdout?.trim() === 'Aqua';

export function realBootIo(emulatorBin: string): BootIo {
  return {
    tool: (tool, cmd, args, ok, limitMs) => run(tool, cmd, args, ok, limitMs),
    startEmulator: (args, logPath) => {
      const fd = openSync(logPath, 'a');
      let exited = false;
      const child = spawn(emulatorBin, args, { detached: true, stdio: ['ignore', fd, fd] });
      closeSync(fd);
      child.on('exit', () => (exited = true));
      child.on('error', () => (exited = true));
      child.unref();
      return {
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
    sleep: (ms) => sleep(ms),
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
const avdNameOf = (io: BootIo, serial: string, limitMs: number) => io.tool('adb', 'adb', ['-s', serial, 'emu', 'avd', 'name'], [0], limitMs).split('\n')[0]?.trim();

// Boots one device and returns when it is ready. A failure leaves whatever started running: the caller shuts it down.
export async function bootDevice(t: BootTarget, io: BootIo, o: { headless: boolean; timeoutSec: number; logPath: string }): Promise<void> {
  const limitMs = o.timeoutSec * 1000;
  if (t.platform === 'ios') {
    // 149: already booted (another call raced us): the next step waits for it all the same.
    try {
      if (!t.resume) io.tool('simctl', 'xcrun', ['simctl', 'boot', t.key], [0, 149], limitMs);
      io.tool('simctl', 'xcrun', ['simctl', 'bootstatus', t.key, '-b'], [0], limitMs);
    } catch (e) {
      throw failed(`${t.resource} did not boot: ${(e as Error).message}`, { resource: t.resource });
    }
    return;
  }
  const serial = t.serial!;
  // Without a window outside a graphical session; -no-snapshot-save keeps a killed session from becoming the next start.
  const headless = o.headless || !io.aqua;
  const proc = t.resume
    ? null
    : io.startEmulator(
        ['-avd', t.key, '-port', String(t.port), '-no-snapshot-save', ...(headless ? ['-no-window', '-gpu', 'swiftshader_indirect'] : [])],
        o.logPath,
      );
  try {
    const deadline = io.now() + limitMs;
    for (;;) {
      if (proc?.exited()) throw failed(`the emulator of ${t.resource} exited before it booted; see ${o.logPath}`, { resource: t.resource, log: o.logPath });
      if (io.now() >= deadline) throw failed(`${t.resource} did not boot within ${o.timeoutSec}s; see ${o.logPath}`, { resource: t.resource, log: o.logPath });
      try {
        if (io.tool('adb', 'adb', ['-s', serial, 'shell', 'getprop', 'sys.boot_completed'], [0], 5000).trim() === '1') break;
      } catch (e) {
        if (!(e instanceof MachineError)) throw e; // adb answers an error while the emulator has not registered yet
      }
      await io.sleep(2000);
    }
    // A console port can be taken by another emulator between the probe and our start: never record a serial that is not ours.
    const name = avdNameOf(io, serial, 5000);
    if (name !== t.key) throw failed(`${serial} is "${name}", not ${t.key}`, { resource: t.resource, serial });
  } catch (e) {
    // The process dibs started may not be listed by adb yet, so no serial can end it: end the process itself.
    proc?.kill();
    throw e;
  }
}

// `adb emu kill` answers before the emulator has ended, and until then neither its AVD nor its console port can be started again.
export async function emulatorEnded(t: BootTarget, io: BootIo, timeoutSec = 60): Promise<void> {
  const deadline = io.now() + timeoutSec * 1000;
  for (;;) {
    const listed = io.tool('adb', 'adb', ['devices'], [0], 5000).split('\n').some((l) => l.split('\t')[0] === t.serial);
    const ports = parseListening(io.tool('lsof', 'lsof', LISTENING_ARGS, [0, 1], 10_000));
    if (!listed && !ports.has(t.port!) && !ports.has(t.port! + 1)) return;
    if (io.now() >= deadline) throw failed(`${t.serial} of ${t.resource} did not end within ${timeoutSec}s`, { resource: t.resource, serial: t.serial });
    await io.sleep(500);
  }
}

export type ShutdownResult = { resource: string; ok: boolean; error?: string };

// Shuts down a device dibs booted. An emulator is killed by its recorded serial only after that serial still answers
// with the recorded AVD name: a serial may have been reused by an emulator of someone else.
export function shutdownDevice(t: BootTarget, io: BootIo, timeoutSec = 60): ShutdownResult {
  const limitMs = timeoutSec * 1000;
  try {
    if (t.platform === 'ios') {
      io.tool('simctl', 'xcrun', ['simctl', 'shutdown', t.key], [0, 164], limitMs); // 164: already shut down
      return { resource: t.resource, ok: true };
    }
    const serial = t.serial!;
    const listed = io.tool('adb', 'adb', ['devices'], [0], 5000).split('\n').some((l) => l.split('\t')[0] === serial);
    if (!listed) return { resource: t.resource, ok: true };
    const name = avdNameOf(io, serial, 5000);
    if (name !== t.key) return { resource: t.resource, ok: false, error: `${serial} is now "${name}", not ${t.key}: left running` };
    io.tool('adb', 'adb', ['-s', serial, 'emu', 'kill'], [0], limitMs);
    return { resource: t.resource, ok: true };
  } catch (e) {
    return { resource: t.resource, ok: false, error: (e as Error).message };
  }
}
