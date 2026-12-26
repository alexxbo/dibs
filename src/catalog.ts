import type { Device, Inventory } from './inventory.ts';
import type { Platform } from './devices.ts';

const keyOf = (d: Device): string | undefined => d.udid ?? d.avd ?? d.serial;
// Every name of a device. A lease is stored under the id the device had when it was taken, so a pin added later over a
// lease named by udid, AVD name or serial still finds it. An id the file no longer holds (a removed or renamed pin,
// a dropped devices: list) names no device: give such leases back first.
export const deviceKeys = (d: Device): string[] => [d.id, d.udid, d.avd, d.serial].filter((k): k is string => !!k);

const CLASS = /^(ios|android):([a-z]+)(?:@(\d+))?$/;
const TAG = /^tag:(.+)$/;

// A selector that names many devices; a lease takes one of them, like `a|b`.
export const isGroupSelector = (s: string): boolean => s.includes('|') || CLASS.test(s) || TAG.test(s);

const PORT = /^port(\+\d+)?$/;
// Selectors that name a device; `port` and `port+N` name none.
export const deviceSelectors = (selectors: string[]): string[] => selectors.filter((s) => !PORT.test(s));
export const isClassSelector = (s: string): boolean => s.split('|').every((p) => CLASS.test(p));

// The platforms a take must discover for these selectors; a plain id could be on either, so it asks for both.
export function platformsOf(selectors: string[]): Set<Platform> {
  const out = new Set<Platform>();
  for (const part of deviceSelectors(selectors).flatMap((s) => s.split('|'))) {
    const m = CLASS.exec(part);
    if (m) out.add(m[1] as Platform);
    else {
      out.add('ios');
      out.add('android');
    }
  }
  return out;
}

// The devices a lease can name: discovery, narrowed and renamed by the inventory overrides. A listed (old-style)
// inventory is an allow-list: its ids stay the lease names, so leases and callers of that file keep working.
export function buildCatalog(inv: Inventory, found: Device[]): Device[] {
  const excluded = new Set(inv.exclude);
  const byKey = new Map(found.flatMap((d) => deviceKeys(d).map((k) => [k, d] as const)));
  let base: Device[] = found;
  if (inv.listed) {
    // A listed device that discovery did not find still has every field `dibs devices` prints.
    base = inv.devices.map((l) => ({ ...(byKey.get(keyOf(l) ?? l.id) ?? { class: null, name: l.id, state: 'unknown' as const }), ...l }));
  }
  const pinnedKeys = new Map(Object.entries(inv.pin).map(([alias, key]) => [key, alias]));
  const out = base
    .filter((d) => !deviceKeys(d).some((k) => excluded.has(k)))
    .map((d) => {
      const alias = deviceKeys(d).map((k) => pinnedKeys.get(k)).find(Boolean);
      const tags = [...new Set(deviceKeys(d).flatMap((k) => inv.tag[k] ?? []))];
      return { ...d, ...(alias && { id: alias }), ...(tags.length && { tags }) };
    });
  const seen = new Set<string>();
  for (const d of out) {
    if (seen.has(d.id)) throw new Error(`two devices have the id "${d.id}": check pin in inventory.yaml`);
    seen.add(d.id);
  }
  return out;
}

// Devices a selector names, in the order of the catalog (newest runtime first). A class matches simulators and
// emulators only: a cabled phone is leased by its id, udid or serial.
export function resolve(devices: Device[], selector: string): Device[] {
  const exact = devices.filter((d) => d.id === selector);
  if (exact.length) return exact;
  const byKey = devices.filter((d) => deviceKeys(d).includes(selector));
  if (byKey.length) return byKey;
  const tag = TAG.exec(selector);
  if (tag) return devices.filter((d) => d.tags?.includes(tag[1]!));
  const c = CLASS.exec(selector);
  if (!c) return [];
  return devices.filter(
    (d) => d.type === 'sim' && d.class === `${c[1]}:${c[2]}` && (c[3] === undefined || Number(d.runtime?.split('.')[0]) === Number(c[3])),
  );
}
