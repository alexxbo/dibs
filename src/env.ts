import type { DatabaseSync } from 'node:sqlite';
import type { Inventory } from './inventory.ts';
import { deviceKeys } from './catalog.ts';
import type { Lease, Owner } from './registry.ts';
import { bootRows } from './lifecycle.ts';

export type OwnerEnv = {
  owner: Owner;
  devices: { id: string; platform: string; type: string; udid?: string; avd?: string; serial?: string; booted_serial?: string }[];
  ports: { port: number; derived_from: number | null }[];
};

// What one owner holds right now, read only: a script turns it into the variables a build or a test run needs.
export function ownerEnv(db: DatabaseSync, inv: Inventory, owner: Owner): OwnerEnv {
  const leases = db.prepare('SELECT * FROM leases WHERE owner_type = ? AND owner_id = ? ORDER BY resource').all(owner.type, owner.id) as Lease[];
  const serials = new Map(bootRows(db).flatMap((r) => (r.serial ? [[r.resource, r.serial] as const] : [])));
  const byId = new Map(inv.devices.flatMap((d) => deviceKeys(d).map((k) => [k, d] as const)));
  const devices = leases.flatMap((l) => {
    const d = byId.get(l.resource);
    if (!d) return [];
    const { id, platform, type, udid, avd, serial } = d;
    // The adb serial of an emulator dibs booted: the one the caller needs for `adb -s`.
    const booted = serials.get(l.resource);
    return [{ id, platform, type, ...(udid && { udid }), ...(avd && { avd }), ...(serial && { serial }), ...(booted && { booted_serial: booted }) }];
  });
  const ports = leases
    .filter((l) => l.resource.startsWith('port:'))
    .map((l) => ({ port: Number(l.resource.slice(5)), derived_from: l.base_port }))
    .sort((a, b) => a.port - b.port);
  return { owner, devices, ports };
}

const quote = (v: string) => `'${v.replace(/'/g, `'\\''`)}'`;
const upper = (s: string) => s.replace(/[^A-Za-z0-9]/g, '_').toUpperCase();

// The variables of one owner's holdings. DIBS_DEVICE_<ID> is the id the platform tools take (udid, avd or serial);
// DIBS_SERIAL_<ID> the adb serial of an emulator dibs booted; DIBS_PORT is the first plain port and DIBS_PORT_PLUS_<N> the port derived from it with +N; DIBS_PORTS lists all.
export function envVars(e: OwnerEnv): [string, string][] {
  const vars: [string, string][] = [['DIBS_OWNER', `${e.owner.type}:${e.owner.id}`]];
  for (const d of e.devices) vars.push([`DIBS_DEVICE_${upper(d.id)}`, d.udid ?? d.avd ?? d.serial ?? d.id]);
  for (const d of e.devices) if (d.booted_serial) vars.push([`DIBS_SERIAL_${upper(d.id)}`, d.booted_serial]);
  const plain = e.ports.filter((p) => p.derived_from === null);
  if (plain[0]) vars.push(['DIBS_PORT', String(plain[0].port)]);
  for (const p of e.ports) if (p.derived_from !== null) vars.push([`DIBS_PORT_PLUS_${p.port - p.derived_from}`, String(p.port)]);
  vars.push(['DIBS_PORTS', e.ports.map((p) => p.port).join(' ')]);
  return vars;
}

// POSIX `export` lines, safe to eval.
export const envSh = (e: OwnerEnv): string => envVars(e).map(([k, v]) => `export ${k}=${quote(v)}`).join('\n');
