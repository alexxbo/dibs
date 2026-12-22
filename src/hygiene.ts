import { MachineError } from './errors.ts';
import type { Finding } from './doctor.ts';

type Tool = (args: string[]) => string; // `xcrun simctl <args>`, throws MachineError

type SimDevice = { udid: string; name: string; isAvailable?: boolean; availabilityError?: string };
type Runtime = { path?: string; mountPath?: string; identifier?: string; state?: string; version?: string; sizeBytes?: number; deletable?: boolean; unusableErrorDetail?: string };

const parse = <T>(text: string, what: string): T => {
  try {
    return JSON.parse(text) as T;
  } catch {
    throw new MachineError('probe-failed', `simctl probe failed: unreadable JSON from ${what}`, { tool: 'simctl', kind: 'failed' });
  }
};

// Simulators CoreSimulator marks unavailable (their runtime is gone) and runtime disk images in state Unusable. An
// Unusable entry that points at the image of a Ready runtime (a second mount of the same file) is not reported: deleting
// it frees nothing and could remove the image the working runtime runs on. Only reported: deleting is a flag.
export function simulatorHygiene(simctl: Tool): { findings: Finding[]; remove: { kind: 'unavailable-simulator' | 'stale-runtime-volume'; id: string; args: string[] }[] } {
  const findings: Finding[] = [];
  const remove: { kind: 'unavailable-simulator' | 'stale-runtime-volume'; id: string; args: string[] }[] = [];
  const devices = parse<{ devices?: Record<string, SimDevice[]> }>(simctl(['list', 'devices', '-j']), 'simctl list devices');
  for (const list of Object.values(devices.devices ?? {})) {
    for (const d of list) {
      if (d.isAvailable !== false) continue;
      findings.push({ kind: 'unavailable-simulator', resource: d.udid, message: `${d.name} (${d.udid}) is unavailable${d.availabilityError ? `: ${d.availabilityError}` : ''}; doctor --delete-unavailable deletes it`, detail: d });
      remove.push({ kind: 'unavailable-simulator', id: d.udid, args: ['delete', d.udid] });
    }
  }
  const runtimes = parse<Record<string, Runtime>>(simctl(['runtime', 'list', '-j']), 'simctl runtime list');
  const inUse = new Set(Object.values(runtimes).filter((r) => r.state === 'Ready').flatMap((r) => [r.path, r.mountPath].filter(Boolean)));
  for (const [id, r] of Object.entries(runtimes)) {
    if (r.state !== 'Unusable' || r.deletable === false) continue;
    if ((r.path && inUse.has(r.path)) || (r.mountPath && inUse.has(r.mountPath))) continue;
    const gb = r.sizeBytes ? Math.round(r.sizeBytes / 1e8) / 10 : null;
    findings.push({
      kind: 'stale-runtime-volume',
      resource: id,
      message: `runtime image ${id}${r.version ? ` (${r.version})` : ''} is unusable${gb ? ` and holds ${gb} GB` : ''}; doctor --delete-stale-runtimes deletes it`,
      detail: r,
    });
    remove.push({ kind: 'stale-runtime-volume', id, args: ['runtime', 'delete', id] });
  }
  return { findings, remove };
}
