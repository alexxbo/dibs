import { DatabaseSync } from 'node:sqlite';
import { existsSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import type { Device, Inventory } from './inventory.ts';
import { simKey } from './devices.ts';

export type OwnerType = 'run' | 'checkout' | 'human';
export type Owner = { type: OwnerType; id: string };
export type Lease = {
  resource: string;
  owner_type: OwnerType;
  owner_id: string;
  note: string | null;
  taken_at: string;
};

export class MachineError extends Error {
  code: 'busy' | 'unknown-resource' | 'booted-without-lease' | 'not-owner' | 'no-free-port' | 'pool-timeout';
  detail: unknown;
  constructor(code: MachineError['code'], message: string, detail?: unknown) {
    super(message);
    this.code = code;
    this.detail = detail;
  }
}

const SCHEMA_VERSION = 2;

// Switching a new file to WAL needs a lock that SQLite refuses at once, ignoring the busy timeout, while another
// process opens the same new file. Only the first open of a registry hits this, so it retries for a few seconds.
function enableWal(db: DatabaseSync): void {
  for (let attempt = 0; ; attempt++) {
    try {
      db.exec('PRAGMA journal_mode = WAL');
      return;
    } catch (e) {
      if (attempt >= 50 || !/locked|busy/i.test((e as Error).message)) throw e;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 100);
    }
  }
}

export function openRegistry(home: string): DatabaseSync {
  mkdirSync(home, { recursive: true });
  const db = new DatabaseSync(join(home, 'leases.db'), { timeout: 5_000 });
  enableWal(db);
  const version = (db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version;
  if (version > SCHEMA_VERSION) {
    db.close();
    throw new Error(`leases.db schema ${version} is newer than this version of dibs (${SCHEMA_VERSION})`);
  }
  if (version < 1) {
    db.exec(`BEGIN IMMEDIATE;
      CREATE TABLE IF NOT EXISTS leases (
        resource   TEXT PRIMARY KEY,
        owner_type TEXT NOT NULL CHECK (owner_type IN ('run', 'checkout', 'human')),
        owner_id   TEXT NOT NULL,
        note       TEXT,
        taken_at   TEXT NOT NULL
      );
      PRAGMA user_version = 1;
      COMMIT;`);
  }
  if (version < 2) {
    db.exec(`BEGIN IMMEDIATE;
      CREATE TABLE IF NOT EXISTS pool_slots (
        pool       TEXT NOT NULL,
        pid        INTEGER NOT NULL,
        owner_type TEXT NOT NULL CHECK (owner_type IN ('run', 'checkout', 'human')),
        owner_id   TEXT NOT NULL,
        command    TEXT NOT NULL,
        started_at TEXT NOT NULL,
        PRIMARY KEY (pool, pid)
      );
      PRAGMA user_version = 2;
      COMMIT;`);
  }
  return db;
}

export function tx<T>(db: DatabaseSync, fn: () => T): T {
  db.exec('BEGIN IMMEDIATE');
  try {
    const out = fn();
    db.exec('COMMIT');
    return out;
  } catch (e) {
    db.exec('ROLLBACK');
    throw e;
  }
}

// Checkout owners are dev worktrees outside any CI run: the lease dies with the path.
function pruneCheckouts(db: DatabaseSync, pathExists: (p: string) => boolean): Lease[] {
  const gone = (db.prepare("SELECT * FROM leases WHERE owner_type = 'checkout'").all() as Lease[]).filter(
    (l) => !pathExists(l.owner_id),
  );
  const del = db.prepare('DELETE FROM leases WHERE resource = ?');
  for (const l of gone) del.run(l.resource);
  return gone;
}

export type Deps = { booted: () => Set<string>; listening: () => Set<number>; pathExists: (p: string) => boolean; now: () => string };
export const realDeps = (booted: () => Set<string>, listening: () => Set<number>): Deps => ({
  booted,
  listening,
  pathExists: existsSync,
  now: () => new Date().toISOString(),
});

// Takes all wanted resources or none. A busy resource is never waited for.
// `port` in wanted means "the first free port of the inventory range"; `a|b` means "the first free of a and b": not
// leased by another owner and not booted without a lease, an own lease first (two runs share a device kind).
export function take(db: DatabaseSync, inv: Inventory, owner: Owner, wanted: string[], note: string | null, deps: Deps): Lease[] {
  if (wanted.length === 0) throw new MachineError('unknown-resource', 'nothing to take');
  const devices = new Map(inv.devices.map((d) => [d.id, d]));
  const asked = wanted.filter((w) => w !== 'port');
  for (const n of asked.flatMap((w) => w.split('|'))) {
    if (!devices.has(n)) throw new MachineError('unknown-resource', `"${n}" is not in the inventory`, { resource: n });
  }
  const single = asked.filter((w) => !w.includes('|'));
  if (new Set(single).size !== single.length) throw new MachineError('unknown-resource', 'a resource is listed twice');

  // External tools run before the write lock, so a slow simctl does not block other takers.
  const candidates = [...new Set(asked.flatMap((w) => w.split('|')))].map((n) => devices.get(n)!);
  const booted = candidates.some((d) => simKey(d)) ? deps.booted() : new Set<string>();
  const listening = asked.length < wanted.length ? deps.listening() : new Set<number>();

  return tx(db, () => {
    pruneCheckouts(db, deps.pathExists);
    const get = db.prepare('SELECT * FROM leases WHERE resource = ?');
    const state = (n: string) => {
      const l = get.get(n) as Lease | undefined;
      if (l) return l.owner_type === owner.type && l.owner_id === owner.id ? 'mine' : 'held';
      const k = simKey(devices.get(n)!);
      return k && booted.has(k) ? 'held' : 'free';
    };
    const chosen = new Set(single);
    const named = asked.map((w) => {
      if (!w.includes('|')) return w;
      const cs = w.split('|').filter((c) => !chosen.has(c));
      const pick = cs.find((c) => state(c) === 'mine') ?? cs.find((c) => state(c) === 'free');
      if (!pick) throw new MachineError('busy', `busy: none of ${w.split('|').join(', ')} is free`, { resource: w });
      chosen.add(pick);
      return pick;
    });
    const sims = named.map((n) => devices.get(n)!).filter((d) => simKey(d));
    const held: Lease[] = [];
    const mine: string[] = [];
    for (const n of named) {
      const l = get.get(n) as Lease | undefined;
      if (!l) continue;
      if (l.owner_type === owner.type && l.owner_id === owner.id) mine.push(n);
      else held.push(l);
    }
    if (held.length) throw new MachineError('busy', `busy: ${held.map((l) => `${l.resource} (${l.owner_type} ${l.owner_id})`).join(', ')}`, held);

    for (const d of sims) {
      if (!mine.includes(d.id) && booted.has(simKey(d)!)) {
        throw new MachineError('booted-without-lease', `${d.id} is booted without a lease; someone may be using it`, { resource: d.id });
      }
    }

    const ins = db.prepare('INSERT INTO leases (resource, owner_type, owner_id, note, taken_at) VALUES (?, ?, ?, ?, ?)');
    const now = deps.now();
    const out: Lease[] = [];
    for (const n of named) {
      if (mine.includes(n)) out.push(get.get(n) as Lease);
      else {
        ins.run(n, owner.type, owner.id, note, now);
        out.push({ resource: n, owner_type: owner.type, owner_id: owner.id, note, taken_at: now });
      }
    }

    const portsWanted = wanted.length - named.length;
    if (portsWanted) {
      const used = new Set(
        (db.prepare("SELECT resource FROM leases WHERE resource LIKE 'port:%'").all() as { resource: string }[]).map((r) => r.resource),
      );
      let got = 0;
      for (let p = inv.ports.from; p <= inv.ports.to && got < portsWanted; p++) {
        const r = `port:${p}`;
        if (used.has(r) || listening.has(p)) continue;
        ins.run(r, owner.type, owner.id, note, now);
        out.push({ resource: r, owner_type: owner.type, owner_id: owner.id, note, taken_at: now });
        got++;
      }
      if (got < portsWanted) throw new MachineError('no-free-port', `no free port in ${inv.ports.from}-${inv.ports.to}`);
    }
    return out;
  });
}

// Owner gives back its own leases; no resources means all of them (the `if: always()` step of a run).
// `force` is the human releasing a lease of an unknown owner when its owner cannot give it back.
export function give(db: DatabaseSync, owner: Owner | null, resources: string[], force: boolean): Lease[] {
  return tx(db, () => {
    const get = db.prepare('SELECT * FROM leases WHERE resource = ?');
    const del = db.prepare('DELETE FROM leases WHERE resource = ?');
    let targets: Lease[];
    if (resources.length === 0) {
      if (!owner || force) throw new MachineError('unknown-resource', 'name the resources, or an owner without --force');
      targets = db.prepare('SELECT * FROM leases WHERE owner_type = ? AND owner_id = ?').all(owner.type, owner.id) as Lease[];
    } else {
      targets = resources.map((r) => get.get(r) as Lease | undefined).filter((l): l is Lease => !!l);
      if (!force) {
        const foreign = targets.filter((l) => !owner || l.owner_type !== owner.type || l.owner_id !== owner.id);
        if (foreign.length) throw new MachineError('not-owner', `not yours: ${foreign.map((l) => `${l.resource} (${l.owner_type} ${l.owner_id})`).join(', ')}`, foreign);
      }
    }
    for (const l of targets) del.run(l.resource);
    return targets;
  });
}

export function list(db: DatabaseSync, pathExists: (p: string) => boolean): Lease[] {
  return tx(db, () => {
    pruneCheckouts(db, pathExists);
    return db.prepare('SELECT * FROM leases ORDER BY resource').all() as Lease[];
  });
}

// Inventory devices with their lease, null when free: a caller picks free ids of a platform, then takes one.
export function devices(db: DatabaseSync, inv: Inventory, pathExists: (p: string) => boolean): (Device & { lease: Lease | null })[] {
  const held = new Map(list(db, pathExists).map((l) => [l.resource, l]));
  return inv.devices.map((d) => ({ ...d, lease: held.get(d.id) ?? null }));
}

export function prune(db: DatabaseSync, pathExists: (p: string) => boolean): Lease[] {
  return tx(db, () => pruneCheckouts(db, pathExists));
}
