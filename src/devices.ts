import { execFile, spawnSync } from 'node:child_process';
import type { Device } from './inventory.ts';
import { MachineError } from './errors.ts';

export type Platform = 'ios' | 'android';
const TIMEOUT_MS = 10_000;
// One call's probes share this budget, so that a call whose tools all hang still ends soon.
const PROBE_BUDGET_MS = 12_000;
export const probeDeadline = (): number => Date.now() + PROBE_BUDGET_MS;

// A probe that cannot answer is an error, never "nothing": handing out a device that is in fact booted breaks someone's run.
// `ownGroup` keeps a signal to dibs' process group, such as Ctrl-C, from the tool. Node's documentation does not list `detached` for
// spawnSync, but spawnSync acts on it.
export function run(tool: string, cmd: string, args: string[], okStatuses: number[] = [0], limitMs = TIMEOUT_MS, deadline = Infinity, ownGroup = false): string {
  const timeoutMs = Math.min(limitMs, deadline - Date.now());
  if (timeoutMs <= 0) throw new MachineError('probe-failed', `${tool} probe timeout: the probes of this call used up their ${PROBE_BUDGET_MS / 1000}s`, { tool, kind: 'timeout' });
  const group = { detached: ownGroup };
  // SIGKILL: spawnSync waits for the tool to end, so one that ignores SIGTERM would pass its limit. The 1 MiB that spawnSync
  // keeps by default is less than simctl answers on a Mac with many simulators.
  const limits = { timeout: timeoutMs, killSignal: 'SIGKILL' as const, maxBuffer: 64 * 1024 * 1024 };
  return answerOf(tool, cmd, args, okStatuses, timeoutMs, spawnSync(cmd, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], ...limits, ...group }));
}

// For a tool that can take minutes. spawnSync holds back every signal to dibs until the tool ends; this ends the tool when `stop` aborts.
export function runUntil(tool: string, cmd: string, args: string[], okStatuses: number[], limitMs: number, stop: AbortSignal): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(cmd, args, { encoding: 'utf8', timeout: limitMs, signal: stop }, (e, stdout, stderr) => {
      // execFile puts the exit status and the name of a system error in one field.
      const status = !e ? 0 : typeof e.code === 'number' ? e.code : null;
      const error = typeof e?.code === 'string' ? e : undefined;
      try {
        resolve(answerOf(tool, cmd, args, okStatuses, limitMs, { status, error, signal: e?.signal ?? null, stdout, stderr }));
      } catch (failure) {
        reject(failure);
      }
    });
  });
}

type Ended = { error?: Error; status: number | null; signal: NodeJS.Signals | null; stdout: string; stderr: string };

function answerOf(tool: string, cmd: string, args: string[], okStatuses: number[], timeoutMs: number, r: Ended): string {
  const fail = (kind: 'missing' | 'timeout' | 'failed', why: string): never => {
    throw new MachineError('probe-failed', `${tool} probe ${kind}: ${why}`, { tool, kind });
  };
  const code = (r.error as NodeJS.ErrnoException | undefined)?.code;
  if (code === 'ENOENT') fail('missing', `${cmd} is not installed or not on PATH`);
  if (code === 'ETIMEDOUT' || r.signal === 'SIGTERM') fail('timeout', `${cmd} ${args.join(' ')} did not answer in ${timeoutMs / 1000}s`);
  if (r.error) fail('failed', r.error.message);
  // /usr/bin/xcrun exists on every Mac, so without Xcode it answers 72 "unable to find utility" instead of ENOENT.
  if (cmd === 'xcrun' && r.status === 72) fail('missing', `${cmd} ${args.join(' ')}: ${r.stderr.trim().slice(0, 200)}`);
  // lsof exits 1 after any error, but also when it found nothing. With -V it then names on stdout what it did not find; after an error
  // stdout is empty. Stderr cannot tell the two apart: macOS writes there too, as it does with MallocStackLogging set.
  const lsofFailed = cmd === 'lsof' && r.status === 1 && !r.stdout.trim();
  if (lsofFailed || !okStatuses.includes(r.status ?? -1)) fail('failed', `${cmd} exited ${r.status}: ${r.stderr.trim().slice(0, 200)}`);
  return r.stdout;
}

// Local TCP ports in LISTEN: a process outside dibs (a Metro bundler of another worktree) holds such a port with no lease.
// Not netstat: started by node it lists no TCP socket at all (2026-11-23).
// shortcut: lsof without root sees only this user's processes; the person and the agents are one user on a typical Mac.
// Upgrade to a bind probe when a runner runs as another user.
const LISTENING_ARGS = ['-V', '-nP', '-iTCP', '-sTCP:LISTEN', '-Fn'];
type Ask = (tool: string, cmd: string, args: string[], okStatuses: number[], limitMs: number, deadline?: number) => string;
export function listeningPorts(deadline?: number, ask: Ask = run): Set<number> {
  const ports = parseListening(ask('lsof', 'lsof', LISTENING_ARGS, [0, 1], TIMEOUT_MS, deadline)); // 1: none, see answerOf
  if (hidesProcesses(ask, deadline)) {
    const why = 'this sandbox hides the processes outside it, so dibs cannot tell which ports are in use; run dibs outside the sandbox (README: Sandboxes)';
    throw new MachineError('probe-failed', `lsof probe failed: ${why}`, { tool: 'lsof', kind: 'failed' });
  }
  return ports;
}

// A sandbox can deny information about the processes outside it, as Claude Code 2.1.358 does: lsof then leaves them out and says nothing.
// macOS refuses a sandbox inside a sandbox, which tells that dibs runs in one. Others, such as Codex's, hide nothing. There lsof also sees
// the daemons that macOS runs for each user: launchd starts them, so they are never inside.
const USER_DAEMONS = '/^(cfprefsd|distnoted|trustd|UserEventAgent)$/';
function hidesProcesses(ask: Ask, deadline?: number): boolean {
  try {
    ask('sandbox-exec', 'sandbox-exec', ['-p', '(version 1)(allow default)', '/usr/bin/true'], [0], TIMEOUT_MS, deadline);
    return false;
  } catch (e) {
    if (!(e instanceof MachineError)) throw e;
  }
  return !/^c/m.test(ask('lsof', 'lsof', ['-V', '-nP', '-a', '-c', USER_DAEMONS, '-d', 'cwd', '-Fc'], [0, 1], TIMEOUT_MS, deadline));
}

// `lsof -Fn`: one `n<address>:<port>` line per socket.
export function parseListening(lsof: string): Set<number> {
  const ports = new Set<number>();
  for (const line of lsof.split('\n')) if (line.startsWith('n')) ports.add(Number(line.slice(line.lastIndexOf(':') + 1)));
  return ports;
}

// Ids of simulators and emulators that are not shut down (ios udid, android avd name), for the platforms asked only:
// a Mac without the Android tools can still lease iOS devices.
export function bootedSims(platforms: Set<Platform>, deadline?: number, timeoutMs = TIMEOUT_MS, ask: Ask = run): Set<string> {
  const booted = new Set<string>();
  if (platforms.has('ios')) {
    let parsed: { devices?: Record<string, { udid: string; state: string }[]> };
    try {
      parsed = JSON.parse(ask('simctl', 'xcrun', ['simctl', 'list', 'devices', '-j'], [0], timeoutMs, deadline));
    } catch (e) {
      if (e instanceof MachineError) throw e;
      throw new MachineError('probe-failed', 'simctl probe failed: unreadable JSON', { tool: 'simctl', kind: 'failed' });
    }
    for (const list of Object.values(parsed.devices ?? {})) for (const d of list) if (d.state !== 'Shutdown') booted.add(d.udid); // Booting and Shutting Down are running too
  }
  if (platforms.has('android')) for (const avd of runningEmulators(deadline, timeoutMs, ask).keys()) booted.add(avd);
  return booted;
}

// An emulator that is ending stays in `adb devices` but answers its console commands with nothing, then refuses the
// connection: 1.5 s in all on a real one (2026-12-24). Only one still silent after this long is a failure.
export const ENDING_MS = 5000;

// Running emulators: avd name -> adb serial. An emulator adb lists but cannot name is an error, not "absent".
export function runningEmulators(deadline?: number, timeoutMs = TIMEOUT_MS, ask: Ask = run): Map<string, string> {
  const out = new Map<string, string>();
  const adb = (...args: string[]) => ask('adb', 'adb', args, [0], timeoutMs, deadline);
  const listed = () => adb('devices').split('\n').map((l) => l.split('\t')[0]!).filter((s) => s.startsWith('emulator-'));
  for (const serial of listed()) {
    const until = Math.min(Date.now() + ENDING_MS, deadline ?? Infinity);
    for (;;) {
      let silent = new MachineError('probe-failed', `adb probe failed: no AVD name for ${serial}`, { tool: 'adb', kind: 'failed' });
      try {
        const avd = adb('-s', serial, 'emu', 'avd', 'name').split('\n')[0]?.trim();
        if (avd) {
          out.set(avd, serial);
          break;
        }
      } catch (e) {
        if (!(e instanceof MachineError) || (e.detail as { kind?: string }).kind !== 'failed') throw e;
        silent = e;
      }
      if (!listed().includes(serial)) break;
      if (Date.now() >= until) throw silent;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 100); // a take probes without await
    }
  }
  return out;
}

export const simKey = (d: Device): string | undefined =>
  d.type !== 'sim' ? undefined : d.platform === 'ios' ? d.udid : d.avd;
