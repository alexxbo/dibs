import { readFileSync } from 'node:fs';
import { parse } from 'yaml';

export type Device = {
  id: string;
  platform: 'ios' | 'android';
  type: 'sim' | 'physical';
  udid?: string; // ios simulator or device
  avd?: string; // android emulator
  serial?: string; // android physical
  // Filled by discovery:
  name?: string;
  class?: string | null; // ios:iphone, ios:ipad, android:phone, android:tablet; null when the device fits none
  runtime?: string; // ios version "27.3", android API level "36"
  state?: 'booted' | 'shutdown' | 'transitional' | 'unknown'; // unknown: listed, and discovery did not find it
  tags?: string[];
  alias?: string; // the pin of a listed device: a second name, since its id stays the lease name
};

// The file holds overrides only; every key is optional. A non-empty `devices` list is the old hand-kept inventory:
// then only those devices can be leased. Without it every discovered device can be leased.
export type Inventory = {
  devices: Device[];
  listed: boolean; // devices came from the file, so it is the allow-list
  exclude: string[]; // id, udid, avd name or serial of a device that is never leased
  pin: Record<string, string>; // stable id -> udid, avd name or serial of a discovered device
  tag: Record<string, string[]>; // id, udid, avd name or serial -> tags, selected with tag:<name>
  ports: { from: number; to: number };
  pools: Record<string, number>; // name -> how many commands at once
  disk: { dispatch_min_gb: number; run_min_gb: number };
  limits: Limits;
};

// Limits of the devices dibs boots. Booted by someone else still counts against them, since they use the same memory.
export type Limits = {
  max_booted: number; // simulators and emulators running at once, whoever booted them
  memory_budget_gb: number | null; // null: half of the memory of this Mac (hw.memsize)
  cost_gb: { ios: number; android: number }; // memory one booted device is counted at
  idle_minutes: number; // a device dibs booted and nobody holds is shut down after this long; 0 never
  boot_timeout_sec: number;
};
// Measured on a 36 GiB Apple silicon Mac, system memory in use before and after a boot (3.5 GB for an iPhone SE
// simulator on iOS 27.3, 3.8 GB for the Pixel_10 emulator booted headless), rounded to the nearest GB.
export const DEFAULT_LIMITS: Limits = { max_booted: 4, memory_budget_gb: null, cost_gb: { ios: 3, android: 4 }, idle_minutes: 30, boot_timeout_sec: 300 };

// Apple's tools print a udid of this form in upper case, and names are compared as text. Other names keep their case: it
// can tell two devices apart. The 40-digit udid of an older iPhone keeps it too, since the tools print that one in lower case.
const UDID = /^[0-9a-f]{8}-([0-9a-f]{16}|([0-9a-f]{4}-){3}[0-9a-f]{12})$/i;
export const asPrinted = (name: string): string => (UDID.test(name) ? name.toUpperCase() : name);

// simctl reads these as every device or every booted one.
const SIMCTL_WORDS = /^(all|booted)$/i;

export const DEFAULT_PORTS = { from: 19000, to: 19999 };
export const DEFAULT_DISK = { dispatch_min_gb: 40, run_min_gb: 15 };

// Every key the file may hold. A device entry may also set what discovery would fill in.
const KEYS = {
  top: ['devices', 'exclude', 'pin', 'tag', 'ports', 'pools', 'disk', 'limits'],
  device: ['id', 'platform', 'type', 'udid', 'avd', 'serial', 'name', 'class', 'runtime', 'state', 'tags'],
  ports: ['from', 'to'],
  disk: ['dispatch_min_gb', 'run_min_gb'],
  limits: ['max_booted', 'memory_budget_gb', 'cost_gb', 'idle_minutes', 'boot_timeout_sec'],
  cost_gb: ['ios', 'android'],
};

// Levenshtein distance, to name the key a misspelt one was meant to be.
function distance(a: string, b: string): number {
  let row = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    const next = [i];
    for (let j = 1; j <= b.length; j++) next[j] = Math.min(row[j]! + 1, next[j - 1]! + 1, row[j - 1]! + (a[i - 1] === b[j - 1] ? 0 : 1));
    row = next;
  }
  return row[b.length]!;
}

const names = (v: unknown): boolean => Array.isArray(v) && v.every((t) => typeof t === 'string' && t);

// A missing file means the defaults; a broken file is an error, never an empty inventory.
export function loadInventory(path: string): Inventory {
  let raw: unknown;
  try {
    raw = parse(readFileSync(path, 'utf8')) ?? {};
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return validateInventory({}, path);
    throw new Error(`inventory ${path}: ${(e as Error).message}`);
  }
  return validateInventory(raw, path);
}

export function validateInventory(raw: unknown, where = 'inventory'): Inventory {
  const fail = (msg: string): never => {
    throw new Error(`${where}: ${msg}`);
  };
  // Without `known` the keys are names the user chose.
  const map = (v: unknown, name: string, known?: string[]): Record<string, unknown> => {
    if (!v || typeof v !== 'object' || Array.isArray(v)) fail(`${name} must be a mapping`);
    for (const k of known ? Object.keys(v as object) : []) {
      if (known!.includes(k)) continue;
      const nearest = known!.reduce((a, b) => (distance(k, b) < distance(k, a) ? b : a));
      fail(`${name}: unknown key "${k}", did you mean "${nearest}"?`);
    }
    return v as Record<string, unknown>;
  };
  const r = map(raw, 'inventory', KEYS.top);

  const ports = map(r.ports ?? DEFAULT_PORTS, 'ports', KEYS.ports);
  if (!Number.isInteger(ports.from) || !Number.isInteger(ports.to)) fail('ports.from and ports.to must be integers');
  const from = ports.from as number;
  const to = ports.to as number;
  if (from < 1024 || to > 65535 || from > to) fail('ports range must be inside 1024..65535 and from <= to');

  const devices = (r.devices ?? []) as unknown[];
  if (!Array.isArray(devices)) fail('devices must be a list');
  const seen = new Set<string>();
  const hardware = new Map<string, string>(); // udid, avd or serial -> the id that lists it
  for (const [i, entry] of devices.entries()) {
    const d = map(entry, `devices[${i}]`, KEYS.device);
    if (typeof d?.id !== 'string' || !d.id) fail('every device needs an id');
    const id = d.id as string;
    if (id === 'port' || id.startsWith('port:')) fail(`device id "${id}" is reserved`);
    if (seen.has(id)) fail(`duplicate device id "${id}"`);
    seen.add(id);
    if (d.platform !== 'ios' && d.platform !== 'android') fail(`device ${id}: platform must be ios or android`);
    if (d.type !== 'sim' && d.type !== 'physical') fail(`device ${id}: type must be sim or physical`);
    if (d.platform === 'ios' && typeof d.udid !== 'string') fail(`device ${id}: ios needs udid`);
    if (d.platform === 'android' && d.type === 'sim' && typeof d.avd !== 'string') fail(`device ${id}: android emulator needs avd`);
    // YAML reads an unquoted 0123 or 27.0 as a number, which matches no name and drops digits.
    for (const key of ['serial', 'runtime']) {
      if (d[key] !== undefined && (typeof d[key] !== 'string' || !d[key])) fail(`device ${id}: ${key} must be text: put ${d[key]} in quotes`);
    }
    if (d.tags !== undefined && !names(d.tags)) fail(`device ${id}: tags must be a list of names`);
    // These reach simctl and adb as arguments and name the emulator log file.
    for (const [key, form] of [['udid', /^[0-9a-f][0-9a-f-]*$/i], ['avd', /^[\w.-]+$/]] as const) {
      const v = d[key];
      if (v !== undefined && (typeof v !== 'string' || !form.test(v) || SIMCTL_WORDS.test(v))) {
        fail(`device ${id}: ${key} "${v}" is not ${key === 'udid' ? 'a udid (hex digits and dashes)' : 'an AVD name (letters, digits, _ . -)'}`);
      }
    }
    for (const key of ['udid', 'avd', 'serial'] as const) {
      if (d[key] === undefined) continue;
      const name = key === 'udid' ? String(d[key]).toUpperCase() : String(d[key]); // a udid is the same in either case
      const other = hardware.get(name);
      if (other !== undefined && other !== id) fail(`devices ${other} and ${id} share the ${key} "${d[key]}"`);
      hardware.set(name, id);
    }
  }
  const pools = map(r.pools ?? {}, 'pools');
  for (const [name, n] of Object.entries(pools)) {
    if (!Number.isInteger(n) || (n as number) < 1) fail(`pool ${name}: size must be an integer >= 1`);
  }

  const disk = map(r.disk ?? DEFAULT_DISK, 'disk', KEYS.disk);
  if (![disk.dispatch_min_gb, disk.run_min_gb].every((v) => typeof v === 'number' && Number.isFinite(v) && v >= 0)) {
    fail('disk.dispatch_min_gb and disk.run_min_gb must be numbers >= 0');
  }
  if ((disk.run_min_gb as number) > (disk.dispatch_min_gb as number)) fail('disk.run_min_gb must be <= dispatch_min_gb');

  const exclude = r.exclude ?? [];
  if (!Array.isArray(exclude) || !exclude.every((x) => typeof x === 'string')) fail('exclude must be a list of ids, udids, avd names or serials');
  const pin = map(r.pin ?? {}, 'pin');
  for (const [alias, key] of Object.entries(pin)) {
    if (typeof key !== 'string' || !key) fail(`pin ${alias}: needs the udid, avd name or serial of a device`);
    if (alias === 'port' || alias.startsWith('port:') || /[|:@]/.test(alias)) fail(`pin id "${alias}" is reserved or has a character of a selector (| : @)`);
  }
  const tag = map(r.tag ?? {}, 'tag');
  for (const [key, tags] of Object.entries(tag)) {
    if (!names(tags)) fail(`tag ${key}: must be a list of names`);
  }

  const lim = map(r.limits ?? {}, 'limits', KEYS.limits);
  const cost = map(lim.cost_gb ?? {}, 'limits.cost_gb', KEYS.cost_gb);
  const num = (v: unknown, def: number, name: string, min: number, max: number, int = false): number => {
    if (v === undefined) return def;
    if (typeof v !== 'number' || !(v >= min && v <= max) || (int && !Number.isInteger(v))) fail(`limits.${name} must be ${int ? 'an integer' : 'a number'} from ${min} to ${max}`);
    return v as number;
  };
  // Upper bounds far past any real Mac: a day to boot (a longer timer overflows), a year of idle time.
  const budget = lim.memory_budget_gb === undefined ? null : num(lim.memory_budget_gb, 0, 'memory_budget_gb', 0.1, 10_000);
  const limits: Limits = {
    max_booted: num(lim.max_booted, DEFAULT_LIMITS.max_booted, 'max_booted', 1, 100, true),
    memory_budget_gb: budget,
    cost_gb: { ios: num(cost.ios, DEFAULT_LIMITS.cost_gb.ios, 'cost_gb.ios', 0.1, 1000), android: num(cost.android, DEFAULT_LIMITS.cost_gb.android, 'cost_gb.android', 0.1, 1000) },
    idle_minutes: num(lim.idle_minutes, DEFAULT_LIMITS.idle_minutes, 'idle_minutes', 0, 525_600),
    boot_timeout_sec: num(lim.boot_timeout_sec, DEFAULT_LIMITS.boot_timeout_sec, 'boot_timeout_sec', 10, 86_400),
  };

  return {
    limits,
    devices: (devices as Device[]).map((d) => ({ ...d, ...(d.udid && { udid: asPrinted(d.udid) }) })),
    listed: devices.length > 0,
    exclude: exclude as string[],
    pin: pin as Record<string, string>,
    tag: tag as Record<string, string[]>,
    ports: { from, to },
    pools: pools as Record<string, number>,
    disk: { dispatch_min_gb: disk.dispatch_min_gb as number, run_min_gb: disk.run_min_gb as number },
  };
}
