import { execFileSync } from 'node:child_process';
import type { Device } from './inventory.ts';

const run = (cmd: string, args: string[]): string | null => {
  try {
    return execFileSync(cmd, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 10_000 });
  } catch {
    return null; // tool missing or failed: nothing is booted through it
  }
};

// Local TCP ports in LISTEN: a process outside dibs (a Metro bundler of another worktree) holds such a port with no lease.
// Not netstat: started by node it lists no TCP socket at all (2026-11-23).
// shortcut: lsof without root sees only this user's processes; the person and the agents are one user on a typical Mac.
// Upgrade to a bind probe when a runner runs as another user.
export function listeningPorts(): Set<number> {
  return parseListening(run('lsof', ['-nP', '-iTCP', '-sTCP:LISTEN', '-Fn']) ?? ''); // exit 1 when none: empty
}

// `lsof -Fn`: one `n<address>:<port>` line per socket.
export function parseListening(lsof: string): Set<number> {
  const ports = new Set<number>();
  for (const line of lsof.split('\n')) if (line.startsWith('n')) ports.add(Number(line.slice(line.lastIndexOf(':') + 1)));
  return ports;
}

// Ids of simulators and emulators that are running now (ios udid, android avd name).
export function bootedSims(): Set<string> {
  const booted = new Set<string>();
  const ios = run('xcrun', ['simctl', 'list', 'devices', 'booted', '-j']);
  if (ios) {
    for (const list of Object.values(JSON.parse(ios).devices ?? {}) as { udid: string; state: string }[][]) {
      for (const d of list) if (d.state === 'Booted') booted.add(d.udid);
    }
  }
  const adb = run('adb', ['devices']);
  for (const line of adb?.split('\n') ?? []) {
    const serial = line.split('\t')[0];
    if (!serial?.startsWith('emulator-')) continue;
    const avd = run('adb', ['-s', serial, 'emu', 'avd', 'name'])?.split('\n')[0]?.trim();
    if (avd) booted.add(avd);
  }
  return booted;
}

export const simKey = (d: Device): string | undefined =>
  d.type !== 'sim' ? undefined : d.platform === 'ios' ? d.udid : d.avd;
