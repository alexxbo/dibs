import { asPrinted, type Device, type Inventory } from './inventory.ts';
import type { Platform } from './devices.ts';

export const keyOf = (d: Device): string | undefined => d.udid ?? d.avd ?? d.serial;
// What the record of a lease has for `d`. A phone listed by its serial as the id, without a `serial`, has a key only while adb lists it, and
// only in a call that asks adb. That key is its id.
export const recordKey = (d: Device): string => keyOf(d) ?? d.id;
// Every name of a device. A lease is stored under the id the device had when it was taken, so a pin added later over a
// lease named by udid, AVD name or serial still finds it. An id the file no longer holds (a removed or renamed pin,
// a dropped devices: list) names no device: registry.ts and dibs env still find its lease by the device recorded with it, but a take
// of its own owner adds a second lease. Give such leases back first.
export const deviceKeys = (d: Device): string[] => [d.id, d.alias, d.udid, d.avd, d.serial].filter((k): k is string => !!k);

// The names that stand for the same device as `word`, without probing anything: a listed inventory holds its devices, a pin
// pairs its id with the udid, AVD name or serial, and `booted` are the records of the devices dibs booted.
export function namesOf(inv: Inventory, booted: { resource: string; key: string; serial: string | null }[], word: string): string[] {
  const groups = [
    ...inv.devices.map((d) => deviceKeys(d)),
    ...Object.entries(inv.pin),
    ...booted.map((r) => [r.resource, r.key, ...(r.serial ? [r.serial] : [])]),
  ];
  // Both spellings: a lease is stored under a listed id or a pin as the file writes it.
  const names = new Set([word, asPrinted(word)]);
  // Twice: a pin over a listed device joins two groups.
  for (let pass = 0; pass < 2; pass++) {
    for (const g of groups) if (g.some((n) => names.has(asPrinted(n)))) for (const n of g) names.add(n).add(asPrinted(n));
  }
  return [...names];
}

const CLASS = /^(ios|android):([a-z]+)(?:@(\d+))?$/;
const TAG = /^tag:(.+)$/;

// A selector that names many devices; a lease takes one of them, like `a|b`.
export const isGroupSelector = (s: string): boolean => s.includes('|') || CLASS.test(s) || TAG.test(s);

// The devices that `word` selects by their tag, under the names inventory.yaml has for them; null when it is no tag.
export const taggedAs = (inv: () => Inventory, word: string): string[] | null => {
  const tag = TAG.exec(word)?.[1];
  if (tag === undefined) return null;
  return [...Object.entries(inv().tag), ...inv().devices.map((d) => [d.id, d.tags ?? []] as const)].flatMap(([name, tags]) => (tags.includes(tag) ? [name] : []));
};

const PORT = /^port(\+\d+)?$/;
// A word of a take that leaves the choice to dibs.
export const isChoice = (s: string): boolean => isGroupSelector(s) || PORT.test(s);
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
// inventory is an allow-list: its ids stay the lease names, so leases and callers of that file keep working, and a pin
// is a second name of a listed device.
export function buildCatalog(inv: Inventory, found: Device[]): Device[] {
  const excluded = new Set(inv.exclude.map(asPrinted));
  const byKey = new Map(found.flatMap((d) => deviceKeys(d).map((k) => [k, d] as const)));
  let base: Device[] = found;
  if (inv.listed) {
    // A listed device that discovery did not find still has every field `dibs devices` prints.
    base = inv.devices.map((l) => ({ ...(byKey.get(recordKey(l)) ?? { class: null, name: l.id, state: 'unknown' as const }), ...l }));
  }
  const pins = Object.entries(inv.pin);
  const out = base.flatMap((d) => {
    const own = deviceKeys(d).map(asPrinted);
    // A pin of another pin of this device counts too: that name would reach nothing.
    const [alias, second] = pins.filter(([, key]) => own.includes(asPrinted(key)) || (Object.hasOwn(inv.pin, key) && own.includes(asPrinted(inv.pin[key]!)))).map(([a]) => a);
    // Only one of the two names would reach the device.
    if (second) throw new Error(`pins "${alias}" and "${second}" name one device: keep one in inventory.yaml`);
    const keys = alias ? [...own, asPrinted(alias)] : own;
    if (keys.some((k) => excluded.has(k))) return [];
    const tags = [...new Set(Object.entries(inv.tag).flatMap(([k, t]) => (keys.includes(asPrinted(k)) ? t : [])))];
    return [{ ...d, ...(alias && (inv.listed ? { alias } : { id: alias })), ...(tags.length && { tags }) }];
  });
  const seen = new Set<string>();
  for (const d of out) {
    // One name on two devices would let a lease of one count as a lease of the other.
    for (const k of new Set(deviceKeys(d).map(asPrinted))) {
      if (seen.has(k)) throw new Error(`two devices have the id "${k}": check devices and pin in inventory.yaml`);
      seen.add(k);
    }
  }
  return out;
}

// Devices a selector names, in the order of the catalog (newest runtime first). A class matches simulators and
// emulators only: a cabled phone is leased by its id, udid or serial.
export function resolve(devices: Device[], selector: string): Device[] {
  const exact = devices.filter((d) => d.id === selector);
  if (exact.length) return exact;
  const byKey = devices.filter((d) => deviceKeys(d).map(asPrinted).includes(asPrinted(selector)));
  if (byKey.length) return byKey;
  const tag = TAG.exec(selector);
  if (tag) return devices.filter((d) => d.tags?.includes(tag[1]!));
  const c = CLASS.exec(selector);
  if (!c) return [];
  return devices.filter(
    (d) => d.type === 'sim' && d.class === `${c[1]}:${c[2]}` && (c[3] === undefined || Number(d.runtime?.split('.')[0]) === Number(c[3])),
  );
}
