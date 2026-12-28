import type { DatabaseSync } from 'node:sqlite';
import type { Device, Inventory } from './inventory.ts';
import { deviceKeys, keyOf, recordKey } from './catalog.ts';
import { basePorts, heldByOther, heldPorts, holdings, type HeldPort, type Lease, type Owner } from './registry.ts';
import { bootRows } from './lifecycle.ts';

export type OwnerEnv = {
  owner: Owner;
  devices: { id: string; platform: string; type: string; udid?: string; avd?: string; serial?: string; booted_serial?: string }[];
  ports: HeldPort[];
};

// What one owner holds right now, read only: a script turns it into the variables a build or a test run needs. The devices recorded with a
// lease tell what it holds, each under the id it has now: inventory.yaml can have the name of the lease on another device by now. A lease
// without a record is found by its name, unless another owner has a lease for that device under a name that is surer.
export function ownerEnv(db: DatabaseSync, inv: Inventory, owner: Owner): OwnerEnv {
  const leases = db.prepare('SELECT * FROM leases WHERE owner_type = ? AND owner_id = ? ORDER BY resource').all(owner.type, owner.id) as Lease[];
  const serials = new Map(bootRows(db).flatMap((r) => (r.serial ? [[r.key, r.serial] as const] : [])));
  // Surest first: the name that the tools know never moves, then the id, then a pin over a listed id, which was the name of the lease when
  // dibs 0.3.0 took a listed device by its class. That version recorded no device, so after a pin moved two owners can each have a lease
  // under a name of this one.
  const surer = (d: Device, resource: string) => {
    const names = [recordKey(d), ...deviceKeys(d)];
    return names.slice(0, Math.max(1, names.indexOf(resource)));
  };
  const held = holdings(db, owner).flatMap(({ resource, key }) =>
    inv.devices.find((d) => (key ? recordKey(d) === key : deviceKeys(d).includes(resource) && !surer(d, resource).some((n) => heldByOther(db, owner, n)))) ?? []);
  // A Set: after a rename the owner can hold one device under both names.
  const devices = [...new Set(held)].map((d) => {
    const { id, platform, type, udid, avd, serial } = d;
    // The adb serial of an emulator dibs booted: the one the caller needs for `adb -s`.
    const booted = serials.get(keyOf(d) ?? '');
    return { id, platform, type, ...(udid && { udid }), ...(avd && { avd }), ...(serial && { serial }), ...(booted && { booted_serial: booted }) };
  });
  return { owner, devices, ports: heldPorts(leases).sort((a, b) => a.port - b.port) };
}

const quote = (v: string) => `'${v.replace(/'/g, `'\\''`)}'`;
export const upper = (s: string) => s.replace(/[^A-Za-z0-9]/g, '_').toUpperCase();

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

// The names under which `env`, the caller's environment, has the device `key`: the end of each DIBS_DEVICE_ variable that says it.
export const namesIn = (env: NodeJS.ProcessEnv, key: string): string[] =>
  Object.entries(env).flatMap(([k, v]) => (v === key ? (/^DIBS_DEVICE_(.+)$/.exec(k)?.slice(1) ?? []) : []));

// POSIX lines, safe to eval: `unset` for what `env`, the caller's environment, still holds from earlier, then the exports.
// `unshown` are the names of devices the owner holds that `e` cannot show, because their platform did not answer: their
// variables are still true, so they stay, but not beside an export of another device under the same name.
export function envSh(e: OwnerEnv, env: NodeJS.ProcessEnv = {}, unshown: string[] = []): string {
  const vars = envVars(e);
  const set = new Set(vars.map(([k]) => k));
  const kept = unshown.map(upper).filter((n) => !set.has(`DIBS_DEVICE_${n}`));
  const names = new Set([...set, ...kept.flatMap((n) => [`DIBS_DEVICE_${n}`, `DIBS_SERIAL_${n}`])]);
  const stale = Object.keys(env).filter((k) => HOLDING.test(k) && !names.has(k));
  return [...(stale.length ? [`unset ${stale.join(' ')}`] : []), ...vars.map(([k, v]) => `export ${k}=${quote(v)}`)].join('\n');
}
