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

export const DEFAULT_PORTS = { from: 19000, to: 19999 };
export const DEFAULT_DISK = { dispatch_min_gb: 40, run_min_gb: 15 };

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
  if (!raw || typeof raw !== 'object') fail('not a mapping');
  const r = raw as Record<string, unknown>;

  const ports = (r.ports ?? DEFAULT_PORTS) as Record<string, unknown>;
  if (!Number.isInteger(ports.from) || !Number.isInteger(ports.to)) fail('ports.from and ports.to must be integers');
  const from = ports.from as number;
  const to = ports.to as number;
  if (from < 1024 || to > 65535 || from > to) fail('ports range must be inside 1024..65535 and from <= to');

  const devices = (r.devices ?? []) as unknown[];
  if (!Array.isArray(devices)) fail('devices must be a list');
  const seen = new Set<string>();
  for (const d of devices as Record<string, unknown>[]) {
    if (typeof d?.id !== 'string' || !d.id) fail('every device needs an id');
    const id = d.id as string;
    if (id === 'port' || id.startsWith('port:')) fail(`device id "${id}" is reserved`);
    if (seen.has(id)) fail(`duplicate device id "${id}"`);
    seen.add(id);
    if (d.platform !== 'ios' && d.platform !== 'android') fail(`device ${id}: platform must be ios or android`);
    if (d.type !== 'sim' && d.type !== 'physical') fail(`device ${id}: type must be sim or physical`);
    if (d.platform === 'ios' && typeof d.udid !== 'string') fail(`device ${id}: ios needs udid`);
    if (d.platform === 'android' && d.type === 'sim' && typeof d.avd !== 'string') fail(`device ${id}: android emulator needs avd`);
  }
  const pools = (r.pools ?? {}) as Record<string, unknown>;
  if (typeof pools !== 'object' || Array.isArray(pools)) fail('pools must be a mapping name: size');
  for (const [name, n] of Object.entries(pools)) {
    if (!Number.isInteger(n) || (n as number) < 1) fail(`pool ${name}: size must be an integer >= 1`);
  }

  const disk = (r.disk ?? DEFAULT_DISK) as Record<string, unknown>;
  if (typeof disk.dispatch_min_gb !== 'number' || typeof disk.run_min_gb !== 'number') {
    fail('disk.dispatch_min_gb and disk.run_min_gb must be numbers');
  }
  if ((disk.run_min_gb as number) > (disk.dispatch_min_gb as number)) fail('disk.run_min_gb must be <= dispatch_min_gb');

  const exclude = r.exclude ?? [];
  if (!Array.isArray(exclude) || !exclude.every((x) => typeof x === 'string')) fail('exclude must be a list of ids, udids, avd names or serials');
  const mapping = (key: string): Record<string, unknown> => {
    const v = r[key] ?? {};
    if (typeof v !== 'object' || Array.isArray(v) || v === null) fail(`${key} must be a mapping`);
    return v as Record<string, unknown>;
  };
  const pin = mapping('pin');
  for (const [alias, key] of Object.entries(pin)) {
    if (typeof key !== 'string' || !key) fail(`pin ${alias}: needs the udid, avd name or serial of a device`);
    if (alias === 'port' || alias.startsWith('port:') || /[|:@]/.test(alias)) fail(`pin id "${alias}" is reserved or has a character of a selector (| : @)`);
  }
  const tag = mapping('tag');
  for (const [key, tags] of Object.entries(tag)) {
    if (!Array.isArray(tags) || !tags.every((t) => typeof t === 'string' && t)) fail(`tag ${key}: must be a list of names`);
  }

  const lim = (r.limits ?? {}) as Record<string, unknown>;
  if (typeof lim !== 'object' || Array.isArray(lim) || lim === null) fail('limits must be a mapping');
  const cost = (lim.cost_gb ?? {}) as Record<string, unknown>;
  const num = (v: unknown, def: number, name: string, min: number, int = false): number => {
    if (v === undefined) return def;
    if (typeof v !== 'number' || !Number.isFinite(v) || v < min || (int && !Number.isInteger(v))) fail(`limits.${name} must be ${int ? 'an integer' : 'a number'} >= ${min}`);
    return v as number;
  };
  const budget = lim.memory_budget_gb === undefined ? null : num(lim.memory_budget_gb, 0, 'memory_budget_gb', 0.1);
  const limits: Limits = {
    max_booted: num(lim.max_booted, DEFAULT_LIMITS.max_booted, 'max_booted', 1, true),
    memory_budget_gb: budget,
    cost_gb: { ios: num(cost.ios, DEFAULT_LIMITS.cost_gb.ios, 'cost_gb.ios', 0.1), android: num(cost.android, DEFAULT_LIMITS.cost_gb.android, 'cost_gb.android', 0.1) },
    idle_minutes: num(lim.idle_minutes, DEFAULT_LIMITS.idle_minutes, 'idle_minutes', 0),
    boot_timeout_sec: num(lim.boot_timeout_sec, DEFAULT_LIMITS.boot_timeout_sec, 'boot_timeout_sec', 10),
  };

  return {
    limits,
    devices: devices as Device[],
    listed: devices.length > 0,
    exclude: exclude as string[],
    pin: pin as Record<string, string>,
    tag: tag as Record<string, string[]>,
    ports: { from, to },
    pools: pools as Record<string, number>,
    disk: { dispatch_min_gb: disk.dispatch_min_gb as number, run_min_gb: disk.run_min_gb as number },
  };
}
