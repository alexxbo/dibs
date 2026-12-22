import { readFileSync } from 'node:fs';
import { parse } from 'yaml';

export type Device = {
  id: string;
  platform: 'ios' | 'android';
  type: 'sim' | 'physical';
  udid?: string; // ios simulator or device
  avd?: string; // android emulator
  serial?: string; // android physical
};

export type Inventory = {
  devices: Device[];
  ports: { from: number; to: number };
  pools: Record<string, number>; // name -> how many commands at once
  disk: { dispatch_min_gb: number; run_min_gb: number };
};

// The human keeps the inventory; a broken file is an error, never an empty inventory.
export function loadInventory(path: string): Inventory {
  let raw: unknown;
  try {
    raw = parse(readFileSync(path, 'utf8'));
  } catch (e) {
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

  const ports = r.ports as Record<string, unknown> | undefined;
  if (!ports || !Number.isInteger(ports.from) || !Number.isInteger(ports.to)) fail('ports.from and ports.to are required integers');
  const from = ports!.from as number;
  const to = ports!.to as number;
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

  const disk = r.disk as Record<string, unknown> | undefined;
  if (!disk || typeof disk.dispatch_min_gb !== 'number' || typeof disk.run_min_gb !== 'number') {
    fail('disk.dispatch_min_gb and disk.run_min_gb are required numbers');
  }
  if ((disk!.run_min_gb as number) > (disk!.dispatch_min_gb as number)) fail('disk.run_min_gb must be <= dispatch_min_gb');

  return {
    devices: devices as Device[],
    ports: { from, to },
    pools: pools as Record<string, number>,
    disk: { dispatch_min_gb: disk!.dispatch_min_gb as number, run_min_gb: disk!.run_min_gb as number },
  };
}
