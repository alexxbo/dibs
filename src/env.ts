import type { DatabaseSync } from 'node:sqlite';
import type { Inventory } from './inventory.ts';
import { deviceKeys } from './catalog.ts';
import type { Lease, Owner } from './registry.ts';

export type OwnerEnv = {
  owner: Owner;
  devices: { id: string; platform: string; type: string; udid?: string; avd?: string; serial?: string }[];
  ports: { port: number; derived_from: number | null }[];
};

// What one owner holds right now, read only: a script turns it into the variables a build or a test run needs.
export function ownerEnv(db: DatabaseSync, inv: Inventory, owner: Owner): OwnerEnv {
  const leases = db.prepare('SELECT * FROM leases WHERE owner_type = ? AND owner_id = ? ORDER BY resource').all(owner.type, owner.id) as Lease[];
  const byId = new Map(inv.devices.flatMap((d) => deviceKeys(d).map((k) => [k, d] as const)));
  const devices = leases.flatMap((l) => {
    const d = byId.get(l.resource);
    if (!d) return [];
    const { id, platform, type, udid, avd, serial } = d;
    return [{ id, platform, type, ...(udid && { udid }), ...(avd && { avd }), ...(serial && { serial }) }];
  });
  const ports = leases
    .filter((l) => l.resource.startsWith('port:'))
    .map((l) => ({ port: Number(l.resource.slice(5)), derived_from: l.base_port }))
    .sort((a, b) => a.port - b.port);
  return { owner, devices, ports };
}

const quote = (v: string) => `'${v.replace(/'/g, `'\\''`)}'`;
const upper = (s: string) => s.replace(/[^A-Za-z0-9]/g, '_').toUpperCase();

// POSIX `export` lines, safe to eval. DIBS_DEVICE_<ID> is the id the platform tools take (udid, avd or serial);
// DIBS_PORT is the first plain port and DIBS_PORT_PLUS_<N> the port derived from it with +N; DIBS_PORTS lists all.
export function envSh(e: OwnerEnv): string {
  const lines = [`export DIBS_OWNER=${quote(`${e.owner.type}:${e.owner.id}`)}`];
  for (const d of e.devices) lines.push(`export DIBS_DEVICE_${upper(d.id)}=${quote(d.udid ?? d.avd ?? d.serial ?? d.id)}`);
  const plain = e.ports.filter((p) => p.derived_from === null);
  if (plain[0]) lines.push(`export DIBS_PORT=${plain[0].port}`);
  for (const p of e.ports) if (p.derived_from !== null) lines.push(`export DIBS_PORT_PLUS_${p.port - p.derived_from}=${p.port}`);
  lines.push(`export DIBS_PORTS=${quote(e.ports.map((p) => p.port).join(' '))}`);
  return lines.join('\n');
}
