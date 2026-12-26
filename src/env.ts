import type { DatabaseSync } from 'node:sqlite';
import type { Inventory } from './inventory.ts';
import { deviceKeys } from './catalog.ts';
import { basePorts, heldPorts, type HeldPort, type Lease, type Owner } from './registry.ts';
import { bootRows } from './lifecycle.ts';

export type OwnerEnv = {
  owner: Owner;
  devices: { id: string; platform: string; type: string; udid?: string; avd?: string; serial?: string; booted_serial?: string }[];
  ports: HeldPort[];
};

// Whether the owner holds a device that `e`, built from a catalog of some selectors only, does not show.
export const missesDevices = (db: DatabaseSync, e: OwnerEnv): boolean =>
  (db.prepare("SELECT count(*) AS n FROM leases WHERE owner_type = ? AND owner_id = ? AND resource NOT LIKE 'port:%'").get(e.owner.type, e.owner.id) as { n: number }).n > e.devices.length;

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
  return { owner, devices, ports: heldPorts(leases).sort((a, b) => a.port - b.port) };
}

const quote = (v: string) => `'${v.replace(/'/g, `'\\''`)}'`;
const upper = (s: string) => s.replace(/[^A-Za-z0-9]/g, '_').toUpperCase();

// The groups of held ids that would be one variable name.
export function sharedNames(e: OwnerEnv): string[][] {
  const byName = new Map<string, string[]>();
  for (const { id } of e.devices) byName.set(upper(id), [...(byName.get(upper(id)) ?? []), id]);
  return [...byName.values()].filter((ids) => ids.length > 1);
}

// The variables of one owner's holdings. DIBS_DEVICE_<ID> is the id the platform tools take (udid, avd or serial);
// DIBS_SERIAL_<ID> the adb serial of an emulator dibs booted; DIBS_PORT is the first of basePorts and DIBS_PORT_PLUS_<N> the port derived from it with
// +N. A port derived from another base is in DIBS_PORTS only, which lists all: a script would pair it with DIBS_PORT.
export function envVars(e: OwnerEnv): [string, string][] {
  const vars: [string, string][] = [['DIBS_OWNER', `${e.owner.type}:${e.owner.id}`]];
  // Ids that differ only in case or punctuation would share a variable, and one device would pass for the other: neither gets one.
  const shared = sharedNames(e);
  const own = e.devices.filter((d) => !shared.some((ids) => ids.includes(d.id)));
  for (const d of own) vars.push([`DIBS_DEVICE_${upper(d.id)}`, d.udid ?? d.avd ?? d.serial ?? d.id]);
  for (const d of own) if (d.booted_serial) vars.push([`DIBS_SERIAL_${upper(d.id)}`, d.booted_serial]);
  const [base] = basePorts(e.ports);
  if (base !== undefined) {
    vars.push(['DIBS_PORT', String(base)]);
    for (const p of e.ports) if (p.derived_from === base) vars.push([`DIBS_PORT_PLUS_${p.port - base}`, String(p.port)]);
  }
  vars.push(['DIBS_PORTS', e.ports.map((p) => p.port).join(' ')]);
  return vars;
}

// Whether a variable tells of one holding, so that it is wrong once the holding is gone.
const HOLDING = /^DIBS_((DEVICE|SERIAL|PORT_PLUS)_[A-Z0-9_]+|PORT)$/;
export const withoutHoldings = (env: NodeJS.ProcessEnv): NodeJS.ProcessEnv => Object.fromEntries(Object.entries(env).filter(([k]) => !HOLDING.test(k)));

// POSIX lines, safe to eval: `unset` for what `env`, the caller's environment, still holds from earlier, then the exports.
// `unshown` are the names of leases the owner holds that `e` cannot show, because their platform did not answer: their
// variables are still true, so they stay.
export function envSh(e: OwnerEnv, env: NodeJS.ProcessEnv = {}, unshown: string[] = []): string {
  const vars = envVars(e);
  const names = new Set([...vars.map(([k]) => k), ...unshown.flatMap((n) => [`DIBS_DEVICE_${upper(n)}`, `DIBS_SERIAL_${upper(n)}`])]);
  const stale = Object.keys(env).filter((k) => HOLDING.test(k) && !names.has(k));
  return [...(stale.length ? [`unset ${stale.join(' ')}`] : []), ...vars.map(([k, v]) => `export ${k}=${quote(v)}`)].join('\n');
}
