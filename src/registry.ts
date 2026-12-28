import { DatabaseSync } from 'node:sqlite';
import { closeSync, mkdirSync, openSync } from 'node:fs';
import { join } from 'node:path';
import type { Device, Inventory, Limits } from './inventory.ts';
import { probeDeadline, runningEmulators, simKey, type Platform } from './devices.ts';
import { MachineError } from './errors.ts';
import { isChoice, isGroupSelector, deviceKeys, keyOf, resolve } from './catalog.ts';
import { BOOT_GRACE_MS, stillRuns, CHECK_DUE, RESTART_DUE, START_DUE, markIdle, bootRows, checkCapacity, type BootRow, type Running } from './lifecycle.ts';
import { CONSOLE_PORTS, freeConsolePort, type BootTarget } from './boot.ts';
import { RESTORING, noState, startOf, type Mode } from './saved.ts';
import { mountPoint, parseProcessOwner, pathExists, processStart, processStarts, type Owner, type OwnerType } from './owner.ts';

export { MachineError } from './errors.ts';
export type { Owner, OwnerType } from './owner.ts';

export type Lease = {
  resource: string;
  owner_type: OwnerType;
  owner_id: string;
  note: string | null;
  taken_at: string;
  base_port: number | null; // set on a derived port such as port+4000: the port it was derived from
};

const SCHEMA_VERSION = 4;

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

const OWNER_TYPES = "('process', 'checkout', 'run', 'human')";
const LEASES = `(
  resource   TEXT PRIMARY KEY,
  owner_type TEXT NOT NULL CHECK (owner_type IN ${OWNER_TYPES}),
  owner_id   TEXT NOT NULL,
  note       TEXT,
  taken_at   TEXT NOT NULL,
  base_port  INTEGER
)`;
const SLOTS = `(
  pool       TEXT NOT NULL,
  pid        INTEGER NOT NULL,
  owner_type TEXT NOT NULL CHECK (owner_type IN ${OWNER_TYPES}),
  owner_id   TEXT NOT NULL,
  command    TEXT NOT NULL,
  started_at TEXT NOT NULL,
  PRIMARY KEY (pool, pid)
)`;

// Simulators and emulators dibs booted itself: only these are shut down by dibs. See lifecycle.ts.
const BOOTED = `(
  key        TEXT PRIMARY KEY,
  resource   TEXT NOT NULL,
  platform   TEXT NOT NULL CHECK (platform IN ('ios', 'android')),
  serial     TEXT,
  port       INTEGER,
  booted_at  TEXT NOT NULL,
  idle_since TEXT,
  due        INTEGER NOT NULL DEFAULT 0 -- 1: a shutdown began and has not succeeded, the next reap ends it; 2, 3 and 4: RESTART_DUE, START_DUE and CHECK_DUE in lifecycle.ts
)`;

// The takes and adopts of a lease that commands of a `dibs run` made, and '' for those outside any run. Only the end of a run tells whether the
// lease goes with it: a mark that no run deletes at its end keeps the lease. See sweep for what a mark does while its run goes on. The table
// does not raise SCHEMA_VERSION, which would lock older versions of dibs out of the file: they can ignore it, since a row goes with its lease
// whoever deletes that (node:sqlite enforces foreign keys).
const TAKEN_IN_RUNS = `(
  resource TEXT NOT NULL REFERENCES leases (resource) ON DELETE CASCADE,
  run      TEXT NOT NULL, -- the runs around the call, outermost first, as in DIBS_RUNS
  PRIMARY KEY (resource, run)
)`;

// The calls that may still give a lease back: a `take --boot` until it answers, and a `dibs run` until its command has ended. A lease no
// call is noted for stands. No SCHEMA_VERSION is raised, as for taken_in_runs.
// `since` is 'run' while the command of a run uses the lease. The calls that still boot under it all carry the same time, so the last of
// them to fail can clean up for the others: a device booted from then on was booted for them only. 'never' sorts after every time.
const OPEN_CALLS = `(
  resource TEXT NOT NULL REFERENCES leases (resource) ON DELETE CASCADE,
  call     TEXT NOT NULL,    -- the dibs process, as a process owner id: a killed one no longer counts
  since    TEXT NOT NULL,
  gives    INTEGER NOT NULL, -- 1: the lease was taken for these calls only, and goes with the last of them; the same for all of them
  PRIMARY KEY (resource, call)
)`;

// When the process that holds a pool slot started, as processStart reads it: its pid alone may belong to another program by now. A slot
// without a row is one of dibs 0.3.0 or older, or of a process whose start time could not be read. No SCHEMA_VERSION is raised, as for
// taken_in_runs.
const SLOT_STARTS = `(
  pool  TEXT NOT NULL,
  pid   INTEGER NOT NULL,
  start TEXT NOT NULL,
  PRIMARY KEY (pool, pid),
  FOREIGN KEY (pool, pid) REFERENCES pool_slots (pool, pid) ON DELETE CASCADE
)`;

// The command of each dibs run, by the leases of that run. It has a process group of its own, so it goes on when its dibs is killed.
// No SCHEMA_VERSION is raised, as for taken_in_runs.
const RUN_COMMANDS = `(
  resource TEXT NOT NULL REFERENCES leases (resource) ON DELETE CASCADE,
  call     TEXT NOT NULL,  -- the dibs process of the run
  command  TEXT NOT NULL,  -- the leader of the command's process group, as a process owner id
  PRIMARY KEY (resource, call)
)`;

// Where the volume of a checkout was mounted when its lease was taken: once it is detached, nothing at the path tells it from a removed
// checkout. No row for the startup volume. No SCHEMA_VERSION is raised, as for taken_in_runs.
const LEASE_VOLUMES = `(
  resource TEXT PRIMARY KEY REFERENCES leases (resource) ON DELETE CASCADE,
  mount    TEXT NOT NULL
)`;

// The udid, AVD name or serial of each leased device. Its id or pin can be renamed in inventory.yaml and taken under the new name while a
// `take --wait` goes on with the names it read, so the name of a lease alone does not tell which device it holds. A lease has a row for
// every device that a take or an adopt answered with it: when its pin moves to another device and its owner takes the pin again, the owner
// may still use the first device. The lease of a device without a row is one of an older dibs, or of a listed device that has only an id.
// No SCHEMA_VERSION is raised, as for taken_in_runs.
const LEASED_DEVICES = `(
  resource TEXT NOT NULL REFERENCES leases (resource) ON DELETE CASCADE,
  key      TEXT NOT NULL,
  PRIMARY KEY (resource, key)
)`;

// How dibs started each emulator it booted, see noteStart. No SCHEMA_VERSION is raised, as for taken_in_runs.
const EMULATOR_STARTS = `(
  key       TEXT PRIMARY KEY,
  booted_at TEXT NOT NULL,
  mode      TEXT NOT NULL CHECK (mode IN ('window', 'headless')),
  restored  INTEGER NOT NULL -- 0: an ordinary start; 1: loading the saved state; 2: has loaded it (saved.ts)
)`;

const userVersion = (db: DatabaseSync) => (db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version;

// v1 and v2 files hold live leases of CI runs, worktrees and people. A CHECK cannot be altered in SQLite, so the tables
// are rebuilt and the rows copied, all in one transaction: a crash leaves the old file whole. The version is read again
// under the lock because another process may have migrated the file since the first read.
function migrate(db: DatabaseSync): void {
  db.exec('BEGIN IMMEDIATE');
  try {
    const from = userVersion(db);
    if (from < SCHEMA_VERSION) {
      if (from < 3) migrateTo3(db, from);
      db.exec(`CREATE TABLE IF NOT EXISTS booted ${BOOTED}`);
      db.exec(`PRAGMA user_version = ${SCHEMA_VERSION}`);
    }
    db.exec('COMMIT');
  } catch (e) {
    db.exec('ROLLBACK');
    throw e;
  }
}

function migrateTo3(db: DatabaseSync, from: number): void {
  if (from === 0) {
    db.exec(`CREATE TABLE IF NOT EXISTS leases ${LEASES}; CREATE TABLE IF NOT EXISTS pool_slots ${SLOTS};`);
    return;
  }
  db.exec(`CREATE TABLE leases_v3 ${LEASES};
    INSERT INTO leases_v3 (resource, owner_type, owner_id, note, taken_at)
      SELECT resource, owner_type, owner_id, note, taken_at FROM leases;
    DROP TABLE leases; ALTER TABLE leases_v3 RENAME TO leases;`);
  if (from >= 2) {
    db.exec(`CREATE TABLE pool_slots_v3 ${SLOTS};
      INSERT INTO pool_slots_v3 SELECT pool, pid, owner_type, owner_id, command, started_at FROM pool_slots;
      DROP TABLE pool_slots; ALTER TABLE pool_slots_v3 RENAME TO pool_slots;`);
  } else {
    db.exec(`CREATE TABLE pool_slots ${SLOTS}`);
  }
}

// SQLite gives leases.db-wal and -shm the mode of leases.db. Only a file that does not exist is opened here: closing any
// descriptor of an open database drops the process's locks on it.
function createPrivate(file: string): void {
  try {
    closeSync(openSync(file, 'wx', 0o600));
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e;
  }
}

export function openRegistry(home: string): DatabaseSync {
  let db: DatabaseSync | undefined;
  try {
    mkdirSync(home, { recursive: true, mode: 0o700 });
    const file = join(home, 'leases.db');
    createPrivate(file);
    db = new DatabaseSync(file, { timeout: 15_000 });
    enableWal(db);
    const version = userVersion(db);
    if (version > SCHEMA_VERSION) throw new Error(`leases.db schema ${version} is newer than this version of dibs (${SCHEMA_VERSION})`);
    if (version < SCHEMA_VERSION) migrate(db);
    db.exec(`CREATE TABLE IF NOT EXISTS taken_in_runs ${TAKEN_IN_RUNS}; CREATE TABLE IF NOT EXISTS open_calls ${OPEN_CALLS}; CREATE TABLE IF NOT EXISTS emulator_starts ${EMULATOR_STARTS}; CREATE TABLE IF NOT EXISTS slot_starts ${SLOT_STARTS}; CREATE TABLE IF NOT EXISTS run_commands ${RUN_COMMANDS}; CREATE TABLE IF NOT EXISTS lease_volumes ${LEASE_VOLUMES}; CREATE TABLE IF NOT EXISTS leased_devices ${LEASED_DEVICES};`);
    return db;
  } catch (e) {
    db?.close();
    if (/locked|busy/i.test((e as Error).message)) throw new MachineError('registry-locked', LOCKED);
    // A sandbox that lets the agent write leases.db but not its folder stops SQLite from creating -wal and -shm. The
    // bare "unable to open database file" names neither the cause nor the fix.
    if (/unable to open|readonly|read-only|disk I\/O|not permitted|permission/i.test((e as Error).message))
      throw new Error(`cannot use the registry in ${home}: ${(e as Error).message}. SQLite writes leases.db-wal and leases.db-shm beside it, so a sandboxed agent needs write access to the whole folder (README: Sandboxes).`);
    throw e;
  }
}

const LOCKED = 'the registry stayed locked by another process for 15 s';

// Inside a transaction of the caller, `fn` joins it: steps that must not be seen apart are wrapped in one by whoever combines them.
export function tx<T>(db: DatabaseSync, fn: () => T): T {
  if (db.isTransaction) return fn();
  try {
    db.exec('BEGIN IMMEDIATE');
  } catch (e) {
    if (/locked|busy/i.test((e as Error).message)) throw new MachineError('registry-locked', LOCKED);
    throw e;
  }
  try {
    const out = fn();
    db.exec('COMMIT');
    return out;
  } catch (e) {
    db.exec('ROLLBACK');
    throw e;
  }
}

// The `dibs run` calls this process is inside of, outermost first: each adds an id of its own for its command. The owner cannot
// tell what that command takes from what the same owner takes in another shell.
export const RUNS_ENV = 'DIBS_RUNS';
// Whom each of these runs acts for, as JSON by run id. Not one with --human: a call without that flag must never act for the human.
const RUN_OWNERS_ENV = 'DIBS_RUN_OWNERS';

export type Deps = {
  booted: (platforms: Set<Platform>, deadline?: number) => Set<string>;
  listening: (deadline?: number) => Set<number>;
  pathExists: (p: string, mount?: string) => boolean; // mount: of LEASE_VOLUMES
  mountPoint?: (p: string) => string | null;
  processStart: (pid: number) => string | null;
  processStarts?: (pids: number[]) => Deps['processStart']; // the same for many at once, see withStarts
  now: () => string;
  // Ids of devices dibs booted itself; a take also reads the booted table, so this only adds ids (tests).
  toolBooted?: () => Set<string>;
  emulators?: (deadline?: number) => Map<string, string>; // running: avd name -> adb serial
  runs?: string[]; // ids of RUNS_ENV
};
export const realDeps = (booted: Deps['booted'], listening: Deps['listening']): Deps => ({
  booted,
  listening,
  emulators: runningEmulators,
  pathExists: (p, mount) => pathExists(p) || (mount !== undefined && mountPoint(mount) !== mount),
  mountPoint,
  processStart,
  processStarts,
  now: () => new Date().toISOString(),
  runs: (process.env[RUNS_ENV] ?? '').split(',').filter(Boolean),
});

// ps can take seconds on a loaded Mac, and while a call asks it under the write lock every other call waits. So each step asks for all
// processes on record before its transaction and judges them by that answer: whoever was gone then is gone for good. A process recorded
// since then has no answer, which counts as alive. macOS gives out process ids in turn, so none is used again within these seconds.
export function withStarts<D extends Pick<Deps, 'processStart' | 'processStarts'>>(db: DatabaseSync, deps: D): D {
  const ids = db.prepare("SELECT owner_id AS id FROM leases WHERE owner_type = 'process' UNION SELECT call FROM open_calls UNION SELECT command FROM run_commands UNION SELECT run FROM taken_in_runs").all() as { id: string }[];
  const pids = ids.flatMap(({ id }) => id.split(',').flatMap((one) => parseProcessOwner(one)?.pid ?? []));
  if (deps.processStarts) return { ...deps, processStart: deps.processStarts(pids) };
  const starts = new Map(pids.map((pid) => [pid, settle(() => deps.processStart(pid))]));
  return {
    ...deps,
    processStart: (pid: number) => {
      const start = starts.get(pid);
      if (!start) throw new Error(`process ${pid} was recorded after ps was asked`);
      return start();
    },
  };
}

// A process owner is dead when its pid is gone or the pid now runs a process that started at another time; a pid whose
// start time cannot be read, now or when the id was written (stored empty), counts as alive.
export function processGone(id: string, startOf: Deps['processStart']): boolean {
  const o = parseProcessOwner(id);
  if (!o) return true;
  try {
    const start = startOf(o.pid);
    return start === null || (o.start !== '' && start !== o.start);
  } catch {
    // processStart throws only for a pid that exists but whose start time cannot be read (a sandbox that blocks ps).
    // A live lease is never deleted, so the owner counts as alive; only pid-reuse detection is lost there.
    return false;
  }
}

// Whether the process group that `leader` led still has a member. While it does, no new process gets its pid; once it has none, one can,
// so a process of that pid that started at another time leads another group.
function groupRuns(leader: string, startOf: Deps['processStart']): boolean {
  const o = parseProcessOwner(leader);
  if (!o) return false;
  try {
    process.kill(-o.pid, 0);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ESRCH') return false;
  }
  try {
    const start = startOf(o.pid);
    return start === null || o.start === '' || start === o.start;
  } catch {
    return true;
  }
}

const runOwners = (): Record<string, Owner> => JSON.parse(process.env[RUN_OWNERS_ENV] || '{}');

// What a run adds to the environment of its command.
export const runEnv = (run: string, owner: Owner, runs: string[] = []): Record<string, string> => ({
  [RUNS_ENV]: [...runs, run].join(','),
  [RUN_OWNERS_ENV]: JSON.stringify({ ...runOwners(), ...(owner.type !== 'human' && { [run]: owner }) }),
});

// Whom the innermost dibs run around this call acts for. Null outside a run, and for a process that outlived its run: it would act on
// what that owner holds later.
export function runOwner(deps: Pick<Deps, 'processStart' | 'runs'>): Owner | null {
  const owners = runOwners();
  const run = deps.runs?.findLast((r) => owners[r] && !processGone(r, deps.processStart));
  return run ? owners[run]! : null;
}

// The leases whose owner is gone.
// A checkout owner dies with its path, but not while its volume is detached; a process owner dies with its process. A lease outlives that
// process while a dibs call uses it: a run that named it in --take, a run whose command was answered with it, or a boot. A run whose dibs
// was killed goes on while its command does. Run and human leases never die by themselves.
// A dibs killed while it shut a device down leaves its lease and a due row. Without that lease a take or an adopt could hand out a device
// that is still shutting down, so it goes only on the platforms in `ends`: there the caller claims each due device again, or drops its row, in this transaction.
export function deadLeases(db: DatabaseSync, deps: Pick<Deps, 'pathExists' | 'processStart'>, ends: Set<Platform>): Lease[] {
  const keep = new Set(bootRows(db).filter((r) => r.due === 1 && !ends.has(r.platform)).map((r) => r.resource));
  const commands = db.prepare('SELECT command FROM run_commands WHERE resource = ? OR call = ?');
  const goesOn = (resource: string, call: string) =>
    !processGone(call, deps.processStart) || (commands.all(resource, call) as { command: string }[]).some((c) => groupRuns(c.command, deps.processStart));
  // '' is no call: it finds the command of a killed run whose own row a later call of the owner has dropped.
  const used = (resource: string) =>
    [...openCalls(db, resource).map((c) => c.call), ...marks(db, resource).flatMap((m) => m.split(',')), ''].some((call) => goesOn(resource, call));
  const volume = db.prepare('SELECT mount FROM lease_volumes WHERE resource = ?');
  const mount = (l: Lease) => (volume.get(l.resource) as { mount: string } | undefined)?.mount;
  return (db.prepare("SELECT * FROM leases WHERE owner_type IN ('checkout', 'process')").all() as Lease[]).filter((l) => {
    if (keep.has(l.resource)) return false;
    return l.owner_type === 'checkout' ? !deps.pathExists(l.owner_id, mount(l)) : processGone(l.owner_id, deps.processStart) && !used(l.resource);
  });
}

// Deletes the leases whose owner is gone, and returns them. Call it inside the write transaction of the caller, with the answers of
// withStarts, so a lease is never judged dead by one process and handed out by another in between.
export function sweep(db: DatabaseSync, deps: Pick<Deps, 'pathExists' | 'processStart'> & Partial<Pick<Deps, 'now'>>, ends = new Set<Platform>()): Lease[] {
  dropMovedNames(db);
  const gone = deadLeases(db, deps, ends);
  const del = db.prepare('DELETE FROM leases WHERE resource = ?');
  for (const l of gone) del.run(l.resource);
  // A recorded device that no call has started is started only under its lease. Left behind, its row would pass for a device dibs booted.
  db.prepare('DELETE FROM booted WHERE due = ? AND resource NOT IN (SELECT resource FROM leases)').run(START_DUE);
  renameRecords(db);
  // A device dibs booted for a dead owner keeps running; its idle time starts when the lease is swept.
  markIdle(db, gone.map((l) => l.resource), deps.now?.() ?? new Date().toISOString());
  return gone;
}

// A boot record has the name of one lease, and a give or a reap asks only whether that name is leased. An owner that renamed the id of a
// device it holds and took it again holds it under both names. When the lease that names the record ends first, the record takes the name of
// the other one, or the device is shut down under its owner. The holder of that lease has not left the device, so no idle time runs. A device
// that no call has started was recorded for the ended lease only, so its record goes. One whose shutdown has begun (due 1) keeps its name:
// under a leased one a give would not claim it.
// Runs in the transaction that deletes the leases, before anything looks a record up by its name.
function renameRecords(db: DatabaseSync): void {
  const held = 'resource NOT IN (SELECT resource FROM leases) AND key IN (SELECT key FROM leased_devices)';
  db.prepare(`DELETE FROM booted WHERE due = ? AND ${held}`).run(START_DUE);
  db.prepare(`UPDATE booted SET idle_since = NULL, resource = (SELECT resource FROM leased_devices WHERE key = booted.key) WHERE due <> 1 AND ${held}`).run();
}

// An id of inventory.yaml can move to another device and be leased for that one while the record of the first device still has it as its name.
// A give would then find the record of the wrong device, and a reap would take the first device for held. So a record whose name is leased
// for other devices only is named by its key. Only leased_devices tells which devices a name is leased for: this runs before leases are deleted.
// A lease of dibs 0.3.0 or older has no device there. Those booted under its name that have no idle time are noted first: when its owner takes
// the moved id again, it may still use them.
function dropMovedNames(db: DatabaseSync): void {
  db.exec(`INSERT INTO leased_devices (resource, key) SELECT resource, key FROM booted JOIN leases USING (resource)
      WHERE idle_since IS NULL AND resource NOT IN (SELECT resource FROM leased_devices);
    UPDATE booted SET resource = key
      WHERE resource IN (SELECT resource FROM leased_devices) AND (resource, key) NOT IN (SELECT resource, key FROM leased_devices);`);
}

const same = (l: Lease, o: Owner) => l.owner_type === o.type && l.owner_id === o.id;
const sameOwner = (a: Lease, b: Lease) => a.owner_type === b.owner_type && a.owner_id === b.owner_id;
// The owner does not tell one lease from another: it can give a device back and take it again. No update changes taken_at.
const sameLease = (a: Lease, b: Lease) => a.resource === b.resource && sameOwner(a, b) && a.taken_at === b.taken_at;
// A call can outlive its leases (`own`): the owner dies or gives the device back, and another owner or a later call of the same one
// leases it while the call still runs. From then on that call must not restart the device, end it or give it back. A lease that the same
// owner had before, under another id of the device, is no such lease: the record of a boot goes over to it, see renameRecords.
export const leasedSince = (db: DatabaseSync, resource: string, own: Lease[]): boolean => {
  const l = db.prepare('SELECT * FROM leases WHERE resource = ?').get(resource) as Lease | undefined;
  return !!l && !own.some((o) => sameLease(o, l) || (sameOwner(o, l) && l.taken_at < o.taken_at));
};
// Whether one of `own` still stands for a device. `names`: a lease keeps the name the device had when it was taken, see deviceKeys.
export const holds = (db: DatabaseSync, names: string[], own: Lease[]): boolean => {
  const get = db.prepare('SELECT * FROM leases WHERE resource = ?');
  return own.some((o) => {
    const l = names.includes(o.resource) && (get.get(o.resource) as Lease | undefined);
    return !!l && sameLease(l, o);
  });
};
export const noteDevice = (db: DatabaseSync, resource: string, key: string | undefined): void => {
  if (key) db.prepare('INSERT OR IGNORE INTO leased_devices (resource, key) VALUES (?, ?)').run(resource, key);
};
// The leases of an owner without its ports, a row per device recorded with one. `key` is null for a lease that has none recorded: only its
// name tells its device.
export const holdings = (db: DatabaseSync, owner: Owner): { resource: string; key: string | null }[] =>
  db.prepare("SELECT resource, key FROM leases LEFT JOIN leased_devices USING (resource) WHERE owner_type = ? AND owner_id = ? AND resource NOT GLOB 'port:*' ORDER BY resource, key")
    .all(owner.type, owner.id) as { resource: string; key: string | null }[];
// The lease that another owner has for the device or id `name`. The name of a lease counts only when it has no recorded device: it can have
// moved to another device.
export const heldByOther = (db: DatabaseSync, owner: Owner, name: string): Lease | undefined =>
  db.prepare('SELECT leases.* FROM leases LEFT JOIN leased_devices USING (resource) WHERE coalesce(key, resource) = ? AND NOT (owner_type = ? AND owner_id = ?)').get(name, owner.type, owner.id) as Lease | undefined;
// The devices recorded with a lease: none for a port, for a listed phone without a serial, and for a lease of an older dibs until
// dropMovedNames finds a device booted under its name.
export const recordedDevices = (db: DatabaseSync, resource: string): string[] =>
  (db.prepare('SELECT key FROM leased_devices WHERE resource = ?').all(resource) as { key: string }[]).map((r) => r.key);
// The leases that LEASED_DEVICES has for a device, whatever their names.
const leasesOn = (db: DatabaseSync, key: string) =>
  db.prepare('SELECT leases.* FROM leases JOIN leased_devices USING (resource) WHERE key = ? ORDER BY resource').all(key) as Lease[];
// What the record of a lease has for `d`. A phone listed by its serial as the id, without a `serial`, has a key only while adb lists it, and
// only in a call that asks adb. That key is its id.
const recordKey = (d: Device): string => keyOf(d) ?? d.id;
const recordedOn = (db: DatabaseSync, d: Device) => leasesOn(db, recordKey(d));
// The leases that have a name of `d` as theirs, in the order of deviceKeys.
const namedOn = (db: DatabaseSync, d: Device): Lease[] => {
  const get = db.prepare('SELECT * FROM leases WHERE resource = ?');
  return deviceKeys(d).flatMap((k) => (get.get(k) as Lease | undefined) ?? []);
};
// Whether a lease that has a name of `d` leaves `d` free: it holds other devices only, since the name has moved to `d`. A lease without a
// recorded device can be for `d`, and so can any lease of a listed device that has only an id: its serial, which a record would have, is not
// known. A listed id can also be the udid, AVD name or serial of `d`, and a lease named by that keeps `d` busy: a take --boot that fails can
// end a device whose key is the name of its lease (`ends` in cli.ts), and a lease of `d` may have no other name left.
const leavesFree = (db: DatabaseSync, d: Device, l: Lease): boolean => {
  const key = keyOf(d);
  const known = recordedDevices(db, l.resource);
  return key !== undefined && l.resource !== key && known.length > 0 && !known.includes(key);
};
// Whether somebody other than `owner` has a lease without a recorded device.
const hasUnrecorded = (db: DatabaseSync, owner?: Owner): boolean =>
  !!db.prepare("SELECT 1 FROM leases LEFT JOIN leased_devices USING (resource) WHERE key IS NULL AND resource NOT GLOB 'port:*' AND NOT (owner_type = ? AND owner_id = ?)").get(owner?.type ?? '', owner?.id ?? '');
// The one of the leases with a name of `d` that keeps `d` from being free for `owner`. While somebody else has a lease without a recorded device,
// each of them does: that lease can be for `d` under the name it had before. One of `owner` does not count: a take of several devices adds its
// own as it goes.
const keeping = (db: DatabaseSync, d: Device, named: Lease[], owner?: Owner): Lease | undefined =>
  named.find((l) => (owner && same(l, owner)) || !leavesFree(db, d, l)) ?? (hasUnrecorded(db, owner) ? named[0] : undefined);
// Whether the records show that nobody holds `d`. That does not make it free: a lease of another device whose name is the udid, AVD name or
// serial of `d` still keeps others from it, see leavesFree. While any lease has no recorded device, one with a name of `d` leaves this open.
export const unleased = (db: DatabaseSync, d: Device): boolean => !recordedOn(db, d).length && (!namedOn(db, d).length || !hasUnrecorded(db));
// The lease that decides whether `owner` gets a device. One of another owner counts under any name, and first: a pin can have moved to a
// device that `owner` holds. When that lease has no recorded device, it comes first only if its name is the udid, AVD name or serial, which no
// other device can get. A lease of another owner that only has the id of `d` as its name holds the device the id has moved from: the own lease
// that holds `d` comes before it, also under a name that is gone. Otherwise the own counts only under a name of `d`, and the one of another
// owner unless it leaves `d` free.
const leaseOn = (db: DatabaseSync, d: Device, owner: Owner): Lease | undefined => {
  const key = recordKey(d);
  const other = heldByOther(db, owner, key);
  const named = namedOn(db, d);
  if (other || !named.length || same(named[0]!, owner)) return other ?? named[0];
  const own = holdings(db, owner).filter((h) => (h.key ?? h.resource) === key).map((h) => h.resource);
  const name = own.find((n) => deviceKeys(d).includes(n)) ?? own[0];
  if (name !== undefined) return db.prepare('SELECT * FROM leases WHERE resource = ?').get(name) as Lease;
  return keeping(db, d, named, owner);
};
// The name of the lease that a take or an adopt answers with, where leaseOn has `l` for the device. A name that is gone can be the id of a
// device that somebody else holds by now, so the answer is then a second lease of the owner. The id of `d` still names a lease of another
// owner there, so it goes by the udid, AVD name or serial. So does a first lease while the id names one: by leavesFree none has that name.
export const answerName = (db: DatabaseSync, d: Device, l: Lease | undefined): string => {
  const key = recordKey(d);
  const leased = db.prepare('SELECT 1 FROM leases WHERE resource = ?');
  if (!l) return leased.get(d.id) ? key : d.id;
  const gone = !deviceKeys(d).includes(l.resource) && !leased.get(key);
  return gone ? key : l.resource;
};
// The lease of a device, whoever holds it. The record counts before the name, as in leaseOn, or a device whose id a pin took over from
// another one would show the owner of that other one. An owner can hold a device twice, under its old name and the new one: then the new.
// Without a record, the lease that a take by the holder of the name would meet: another owner's under the udid, AVD name or serial goes first.
// One that leaves the device free does not count, as in leaseOn.
export const deviceLease = (db: DatabaseSync, d: Device): Lease | undefined => {
  const recorded = recordedOn(db, d);
  const named = keeping(db, d, namedOn(db, d));
  return recorded.find((l) => deviceKeys(d).includes(l.resource)) ?? recorded[0] ?? (named && (heldByOther(db, { type: named.owner_type, id: named.owner_id }, recordKey(d)) ?? named));
};
function insertLease(db: DatabaseSync, l: Lease, deps: Pick<Deps, 'runs' | 'mountPoint'>): Lease {
  const runs = deps.runs ?? [];
  db.prepare('INSERT INTO leases (resource, owner_type, owner_id, note, taken_at, base_port) VALUES (?, ?, ?, ?, ?, ?)').run(l.resource, l.owner_type, l.owner_id, l.note, l.taken_at, l.base_port);
  if (runs.length) db.prepare('INSERT INTO taken_in_runs (resource, run) VALUES (?, ?)').run(l.resource, runs.join());
  const mount = l.owner_type === 'checkout' ? deps.mountPoint?.(l.owner_id) : null;
  if (mount && mount !== '/') db.prepare('INSERT INTO lease_volumes (resource, mount) VALUES (?, ?)').run(l.resource, mount);
  return l;
}

type OpenCall = { call: string; since: string; gives: number };
const openCalls = (db: DatabaseSync, resource: string) => db.prepare('SELECT * FROM open_calls WHERE resource = ?').all(resource) as OpenCall[];
const otherCalls = (db: DatabaseSync, resource: string, call: string | undefined, deps: Pick<Deps, 'processStart'>) =>
  openCalls(db, resource).filter((c) => c.call !== call && !processGone(c.call, deps.processStart));
const boots = (c: OpenCall) => c.since !== 'run';
// Whether a call has been answered with this lease, or a dibs run uses it. The one of a killed call that never had an answer is not in use.
const inUse = (db: DatabaseSync, resource: string): boolean => {
  const calls = openCalls(db, resource);
  return !calls.length || calls.some((c) => !c.gives || !boots(c));
};
// The dibs run or take --boot that took this lease died before it could answer or give it back, and no take has asked for it since.
// Its command may still run in its own process group, so this alone does not say that the lease is free.
export const abandoned = (db: DatabaseSync, resource: string, deps: Pick<Deps, 'processStart'>): boolean =>
  openCalls(db, resource).some((c) => c.gives) && !otherCalls(db, resource, undefined, deps).length;
const marks = (db: DatabaseSync, resource: string) => (db.prepare('SELECT run FROM taken_in_runs WHERE resource = ?').all(resource) as { run: string }[]).map((m) => m.run);
// The leases that an owner has on the devices of this one by other ids.
const twins = (db: DatabaseSync, resource: string) =>
  db.prepare('SELECT * FROM leases WHERE resource <> ? AND resource IN (SELECT resource FROM leased_devices WHERE key IN (SELECT key FROM leased_devices WHERE resource = ?))').all(resource, resource) as Lease[];
const dropCall = (db: DatabaseSync, resource: string, call: string) => db.prepare('DELETE FROM open_calls WHERE resource = ? AND call = ?').run(resource, call);

// Notes a take on each lease it answers, so that no other call of the owner gives the lease back or ends the device under it. A call that may
// still end without the lease joins the ones that do; any other take has its answer now. A call also joins the ones that boot the device under
// another id of it: it counts from the same time as they do. A lease on which its owner was answered since then stands, so a call that joins
// that one never ends the device.
function noteCall(db: DatabaseSync, leases: Lease[], plan: BootPlan | undefined, now: string, deps: Pick<Deps, 'processStart' | 'runs'>): void {
  for (const l of leases) {
    if (!plan?.call) {
      answer(db, l.resource, deps);
      continue;
    }
    const others = otherCalls(db, l.resource, plan.call, deps);
    // Killed calls: their leases stand. One that was still to give the lease back stays noted, so that doctor shows the lease once this call ends.
    if (!others.length) db.prepare('DELETE FROM open_calls WHERE resource = ? AND gives = 0').run(l.resource);
    const created = plan.created.some((c) => c.resource === l.resource);
    const joined = twins(db, l.resource).flatMap((t) => otherCalls(db, t.resource, plan.call, deps).filter(boots).map((c) => ({ since: c.since, taken: t.taken_at })));
    // A lease that had its answer before the calls that boot stands for them all, from when it was taken. A new lease does not get 'never' from
    // it: its call leaves the device to that lease only while the owner has it (leftToOther). A lease that stands does: the device can have run
    // for it before these calls, and stays on when the owner gives the other lease back.
    const [older] = joined.map((c) => (c.since === 'never' ? c.taken : c.since)).sort();
    const answered = older && (l.taken_at >= older || joined.some((c) => c.since === 'never'));
    const since = others.find(boots)?.since ?? (answered && !created && inUse(db, l.resource) ? 'never' : older ?? now);
    db.prepare('INSERT OR REPLACE INTO open_calls (resource, call, since, gives) VALUES (?, ?, ?, ?)').run(l.resource, plan.call, since, others[0]?.gives ?? (created ? 1 : 0));
  }
}

// The owner is answered with this lease, or starts a command that uses it. A call that boots the device under another id leaves it to a lease
// that was taken no earlier than its `since` (leftToOther), so for an older lease that time goes back. One whose own lease stands without it
// ends nothing from now on, as under one id: with an earlier time it could end a device that ran before it.
const noteUse = (db: DatabaseSync, resource: string) =>
  db.prepare(`UPDATE open_calls SET since = CASE gives WHEN 1 THEN used.taken_at ELSE 'never' END FROM leases AS used
    WHERE used.resource = ? AND since >= used.taken_at AND since NOT IN ('never', 'run') AND open_calls.resource <> used.resource
    AND open_calls.resource IN (SELECT resource FROM leased_devices WHERE key IN (SELECT key FROM leased_devices WHERE resource = used.resource))`).run(resource);

// A call has its answer: the lease stands, with what the open calls have booted under it and what they boot later. The calls stay noted, so
// that each still sees that another one waits for the device. An answer to the command of a run changes nothing while the lease goes with that
// run, which ends after everything its command started. Otherwise it leaves a mark.
function answer(db: DatabaseSync, resource: string, deps: Pick<Deps, 'processStart' | 'runs'>): void {
  const runs = deps.runs ?? [];
  const giving = otherCalls(db, resource, undefined, deps).filter((c) => c.gives);
  db.prepare("UPDATE open_calls SET since = 'never' WHERE resource = ? AND since <> 'run'").run(resource);
  noteUse(db, resource);
  if (giving.some((c) => !boots(c) && runs.includes(c.call))) return;
  db.prepare('UPDATE open_calls SET gives = 0 WHERE resource = ?').run(resource);
  const mark = (run: string) => db.prepare('INSERT OR IGNORE INTO taken_in_runs (resource, run) VALUES (?, ?)').run(resource, run);
  // While calls still give the lease back, a mark is only of a call that has no answer yet. A lease that no call gives back and that has no
  // mark stands already, and must still stand when this run ends.
  if (giving.length) db.prepare('DELETE FROM taken_in_runs WHERE resource = ?').run(resource);
  else if (!marks(db, resource).length) mark('');
  mark(runs.join());
}

// What a call that fails now may undo under a lease. Null: nothing, the lease is gone. `last`: no other call boots under it any more.
// `alone`: nor uses the device, but for the runs around this call, which wait for it, also under the lease that its owner has on it by an
// older id. `goes`: no other call needs the lease.
export function openCall(db: DatabaseSync, l: Lease, call: string, deps: Pick<Deps, 'processStart' | 'runs'>): { since: string; last: boolean; alone: boolean; goes: boolean } | null {
  const own = holds(db, [l.resource], [l]) && openCalls(db, l.resource).find((c) => c.call === call);
  if (!own) return null;
  const others = otherCalls(db, l.resource, call, deps);
  const users = [...others, ...twins(db, l.resource).flatMap((t) => otherCalls(db, t.resource, call, deps))];
  return { since: own.since, last: !others.some(boots), alone: users.every((c) => deps.runs?.includes(c.call)), goes: own.gives === 1 && !others.length };
}

// Whether a call that fails leaves the device `key` to a lease that its owner has on it by another id than `own`, the leases of this call: another
// call still boots under that lease, or was answered with it since the calls that boot began (`since`, see noteUse). One that had its answer
// before that is no reason: the device was not booted for it. Asked when the call fails and not noted before, because the owner can give that
// lease back until then.
export const leftToOther = (db: DatabaseSync, key: string, own: Lease[], call: string, since: string, deps: Pick<Deps, 'processStart'>): boolean =>
  leasesOn(db, key).filter((l) => !own.some((o) => o.resource === l.resource))
    .some((l) => otherCalls(db, l.resource, call, deps).some(boots) || (l.taken_at >= since && inUse(db, l.resource)));

// After a rename of its id in inventory.yaml an owner can hold a device under two leases, each with calls of its own. The last call under one of
// them (`resource`) passes its `since` on to the calls of the lease that names the boot record, or a device it booted would run on after they
// have all failed. Calls of one lease share their `since` already. Nothing is passed on while the device may be in use: the lease stands
// without its calls, a dibs run uses it, or there is a third lease, whose calls are not looked at.
export const passOnSince = (db: DatabaseSync, resource: string, since: string): void => {
  db.prepare(`UPDATE open_calls SET since = ? WHERE since > ? AND since <> 'never' AND gives = 1
    AND resource NOT IN (SELECT resource FROM open_calls WHERE since = 'run')
    AND resource IN (SELECT booted.resource FROM booted JOIN leased_devices USING (key) WHERE leased_devices.resource = ? AND booted_at >= ?
      AND (SELECT count(*) FROM leased_devices AS held WHERE held.key = booted.key) = 2)`).run(since, since, resource, since);
};

// A call answers with these leases. One without a row of this call is not its own any more.
export const answerCall = (db: DatabaseSync, leases: Lease[], call: string, deps: Pick<Deps, 'processStart' | 'runs'>): void => tx(db, () => {
  for (const { resource } of leases) {
    if (!openCalls(db, resource).some((c) => c.call === call)) continue;
    answer(db, resource, deps); // while the row still tells whether the lease would have gone with this call
    dropCall(db, resource, call);
  }
});

// A call ends without them: gives back those that no other call needs. Inside a transaction of the caller.
export function endCall(db: DatabaseSync, leases: Lease[], call: string, deps: Pick<Deps, 'processStart'>): Lease[] {
  const failed = leases.filter((l) => openCall(db, l, call, deps)?.goes);
  for (const l of leases) dropCall(db, l.resource, call);
  return drop(db, failed);
}

// The command of a dibs run starts. Returns the leases that were taken for it, or for calls it shares them with.
export const startRun = (db: DatabaseSync, leases: Lease[], call: string): Lease[] => tx(db, () => leases.filter((l) => {
  const row = openCalls(db, l.resource).find((c) => c.call === call);
  if (row) {
    db.prepare("UPDATE open_calls SET since = CASE call WHEN ? THEN 'run' ELSE 'never' END WHERE resource = ? AND since <> 'run'").run(call, l.resource);
    noteUse(db, l.resource);
  }
  return row?.gives;
}));

export const noteCommand = (db: DatabaseSync, leases: Lease[], call: string, command: string): void => tx(db, () => {
  const note = db.prepare('INSERT OR REPLACE INTO run_commands (resource, call, command) SELECT resource, ?, ? FROM leases WHERE resource = ?');
  for (const l of leases) note.run(call, command, l.resource);
});

// The command of a dibs run has ended. Gives back those of its `leases` that no other call of the owner uses, waits for or was answered with.
// If only calls that boot are left and they all fail, the last one also ends what this run has booted. `own`: the answer of startRun. Such a
// lease goes with the run also after the command gave it back and took it again; one that was held before the run does not.
export const endRun = (db: DatabaseSync, leases: Lease[], own: Lease[], call: string, deps: Pick<Deps, 'processStart'>): Lease[] => tx(db, () => drop(db, leases.flatMap((l) => {
  db.prepare('DELETE FROM run_commands WHERE resource = ? AND call = ?').run(l.resource, call);
  const now = db.prepare('SELECT * FROM leases WHERE resource = ?').get(l.resource) as Lease | undefined;
  if (!now || !sameOwner(now, l)) return [];
  const row = openCalls(db, l.resource).find((c) => c.call === call);
  dropCall(db, l.resource, call);
  if (!row?.gives) {
    const mine = row || own.includes(l) ? marks(db, l.resource).filter((m) => m.split(',').includes(call)) : [];
    for (const m of mine) db.prepare('DELETE FROM taken_in_runs WHERE resource = ? AND run = ?').run(l.resource, m);
    if (!mine.length || marks(db, l.resource).length) return [];
  }
  const others = otherCalls(db, l.resource, call, deps);
  db.prepare('UPDATE open_calls SET gives = 1 WHERE resource = ?').run(l.resource);
  if (others.every(boots)) db.prepare('UPDATE open_calls SET since = ? WHERE resource = ?').run(now.taken_at, l.resource);
  if (others.length) return [];
  passOnSince(db, l.resource, now.taken_at);
  return [now];
})));

// A base port takes the ports derived from it along: left behind, they would stand beside the pair of the owner's next take. The owner is
// compared because a registry of an earlier version can hold a derived port whose base belongs to somebody else by now.
export function drop(db: DatabaseSync, leases: Lease[]): Lease[] {
  const derived = db.prepare("SELECT * FROM leases WHERE 'port:' || base_port = ? AND owner_type = ? AND owner_id = ?");
  const all = leases.flatMap((l) => [l, ...(derived.all(l.resource, l.owner_type, l.owner_id) as Lease[])]);
  const gone = [...new Map(all.map((l) => [l.resource, l])).values()];
  dropMovedNames(db);
  for (const l of gone) db.prepare('DELETE FROM leases WHERE resource = ?').run(l.resource);
  renameRecords(db);
  return gone;
}

export type HeldPort = { port: number; derived_from: number | null };
export const heldPorts = (leases: Lease[]): HeldPort[] =>
  leases.filter((l) => l.resource.startsWith('port:')).map((l) => ({ port: Number(l.resource.slice(5)), derived_from: l.base_port }));

// The ports an owner took as plain ports, first the one that `port+N` counts from. take and env both go by this order: with every derived port
// above one base, one DIBS_PORT fits every DIBS_PORT_PLUS_N. So a base with derived ports comes before a lower port that was free only later.
// Two bases can have some only in a registry of an earlier version: then the one with most of the `asked` offsets comes first.
export function basePorts(ports: HeldPort[], asked: number[] = []): number[] {
  const above = (base: number) => ports.filter((p) => p.derived_from === base);
  const has = (base: number) => above(base).filter((p) => asked.includes(p.port - base));
  return ports.filter((p) => p.derived_from === null).map((p) => p.port)
    .sort((a, b) => has(b).length - has(a).length || above(b).length - above(a).length || a - b);
}

// The boot records of these devices. A boot or a shutdown by dibs changes them, a lease alone does not.
const bootRecords = (db: DatabaseSync, keys: Set<string>): string =>
  JSON.stringify(bootRows(db).filter((r) => keys.has(r.key)).map((r) => [r.key, r.booted_at, r.due]));

// How often a call probes before it gives up on devices whose boot records change under every probe. On a loaded Mac where a probe takes
// 3 s this is a minute, in which other calls have booted or ended the devices each time.
const PROBE_ROUNDS = 20;

// Asks the probes without the write lock, so a slow tool delays only its own call, then runs `decide` under the lock. An answer is
// used only while the boot records of `keys` are as they were before the probes were asked: a device that dibs has booted or shut
// down since would be judged by a stale answer. `check` runs under the lock before each use of it, and throws when the call has its
// answer without probes. `decide` answers null when it needs a probe that was not due before. Both get the deps of withStarts.
function probeAndLock<P, T>(db: DatabaseSync, deps: Deps, keys: Set<string>, check: (deps: Deps) => void, probe: () => P, decide: (seen: P, deps: Deps) => T | null): T {
  for (let round = 0; round < PROBE_ROUNDS; round++) {
    const known = withStarts(db, deps);
    const before = tx(db, () => (check(known), bootRecords(db, keys)));
    const seen = probe();
    const done = tx(db, () => {
      check(known);
      return bootRecords(db, keys) === before ? decide(seen, known) : null;
    });
    if (done) return done;
  }
  throw new MachineError('busy', 'busy: other dibs calls kept booting or shutting down the devices while this one probed them', []);
}

// Asks now and answers later, also with the error: a probe that only some outcomes need must not fail the others.
function settle<T>(fn: () => T): () => T {
  try {
    const value = fn();
    return () => value;
  } catch (e) {
    return () => {
      throw e;
    };
  }
}

const holder = (l: Lease) => `${l.resource} (${l.owner_type} ${l.owner_id})`;
// A failed call keeps its lease until it has shut the device down, and a reap that tries again is noted on that lease meanwhile. The device is
// busy for its owner too: it would go away under the new holder.
export const ending = (db: DatabaseSync, l: Lease, deps: Pick<Deps, 'processStart'>): boolean =>
  bootRows(db).some((r) => r.due === 1 && [r.resource, r.key].includes(l.resource)) && otherCalls(db, l.resource, undefined, deps).some(boots);
const PORT_PLUS = /^port\+(\d+)$/;

// Takes all wanted resources or none. A busy resource is never waited for here (`take --wait` retries the whole call).
// `port` in wanted means "the first free port of the inventory range"; `port+N` means "the port N above that one",
// which must be free too (Maestro next to Metro); `a|b` means "the first free of a and b": not leased by another owner
// and not booted without a lease, an own lease first (two runs share a device kind).
// An owner that already holds ports gets them again, so a retried take never grows the lease set.
// The probes run before the write lock, see probeAndLock.
// What a take created (`created`) and, with `boot`, what it must boot, both filled by take; the caller boots the targets after the lock
// is released, since a boot takes minutes. `rows` are the records of the targets to start as this take leaves them: another call of the
// owner may plan the same devices as soon as the lock is free, and only the records tell its boots from the ones of this call.
// `call`: the process of a `take --boot` or a `dibs run`, which may end without its leases (OPEN_CALLS).
// `saved`: emulators only, each started from its saved state; `has` says whether an AVD has one for `mode`.
// `uncounted`: for each platform whose running devices the cap could not count, why.
export type BootPlan = { limits: Limits; boot: boolean; saved?: { mode: Mode; has: (avd: string) => boolean }; call?: string; totalBytes?: number; targets: BootTarget[]; created: Lease[]; rows: BootRow[]; uncounted?: Uncounted };
export type Uncounted = Map<Platform, string>;

// Gives each group of a take a device of its own; `choices` are the devices it can have, best first. In the order written, a group gets its
// best device that no other has; when others have them all, one of those moves to another device if it can (augmenting paths: trying every
// combination would take minutes under the write lock). The devices the owner holds are shared out first, to as many groups as they can
// serve: a repeated take gets the devices of the first one, whatever became free since. `none` throws for a group that is left without.
function shareOut(choices: string[][], mine: (id: string) => boolean, none: (group: number, taken: Set<string>) => never): string[] {
  const holder = new Map<string, number>(); // device -> group
  const place = (g: number, usable: (id: string) => boolean, tried = new Set<string>()): boolean => {
    const ids = choices[g]!.filter(usable);
    const id = ids.find((c) => !holder.has(c)) ?? ids.find((c) => !tried.has(c) && place(holder.get(c)!, usable, tried.add(c)));
    if (id === undefined) return false;
    holder.set(id, g);
    return true;
  };
  const left = choices.map((_, g) => g).filter((g) => !place(g, mine));
  for (const g of left) if (!place(g, () => true)) none(g, new Set(holder.keys()));
  const out: string[] = [];
  for (const [id, g] of holder) out[g] = id;
  return out;
}

const UUID = /^[0-9A-F]{8}-([0-9A-F]{4}-){3}[0-9A-F]{12}$/i;

export function take(db: DatabaseSync, inv: Inventory, owner: Owner, wanted: string[], note: string | null, deps: Deps, plan?: BootPlan): Lease[] {
  if (wanted.length === 0) throw new Error('nothing to take');
  const bare = wanted.filter((w) => w === 'port').length;
  const offsets: number[] = [];
  for (const w of wanted) {
    const m = PORT_PLUS.exec(w);
    if (!m) continue;
    const k = Number(m[1]);
    if (k < 1 || k > 65535 || offsets.includes(k)) throw new MachineError('unknown-resource', `"${w}" is not a valid or is a repeated derived port`, { resource: w });
    offsets.push(k);
  }
  if (offsets.length && bare === 0) throw new MachineError('unknown-resource', 'port+N needs a "port" in the same take', { resource: `port+${offsets[0]}` });
  const asked = wanted.filter((w) => w !== 'port' && !PORT_PLUS.test(w));
  // Each asked selector becomes the ids it can be: one for an id, udid, avd name or serial, an ordered list for `a|b`,
  // a class (ios:iphone@27) or a tag.
  const groups = asked.map((raw) => {
    const ids = raw.split('|').flatMap((part) => {
      const found = resolve(inv.devices, part);
      if (!found.length) {
        const what = isGroupSelector(part) ? `no device matches "${part}"` : `"${part}" is not a known device`;
        throw new MachineError('unknown-resource', what, { resource: part });
      }
      return isGroupSelector(part) ? found.map((d) => d.id) : [found[0]!.id];
    });
    return { raw, ids: [...new Set(ids)], single: !isGroupSelector(raw) };
  });
  const single = groups.filter((g) => g.single).map((g) => g.ids[0]!);
  if (new Set(single).size !== single.length) throw new Error('a resource is listed twice');

  const devices = new Map(inv.devices.map((d) => [d.id, d]));
  const candidates = [...new Set(groups.flatMap((g) => g.ids))].map((n) => devices.get(n)!);
  const platforms = new Set(candidates.filter((d) => simKey(d)).map((d) => d.platform));

  const get = db.prepare('SELECT * FROM leases WHERE resource = ?');
  const leaseOf = (n: string) => leaseOn(db, devices.get(n)!, owner);
  const check = (deps: Deps) => {
    sweep(db, deps);
    // A named device someone else holds is busy whatever the probes say: answer before running them.
    const early = single.map(leaseOf).filter((l): l is Lease => !!l && (!same(l, owner) || ending(db, l, deps)));
    if (early.length) throw new MachineError('busy', `busy: ${early.map((l) => holder(l) + (same(l, owner) ? ' is being shut down' : '')).join(', ')}`, early);
  };
  const portsWanted = bare > 0;
  const recordId = (r: BootRow) => `${r.key} ${r.booted_at}`;
  const probe = () => {
    const deadline = probeDeadline();
    const booted = platforms.size ? deps.booted(platforms, deadline) : new Set<string>();
    // The record of a device that no longer runs is dropped, unless its boot may still be in progress or the device is leased. One
    // that runs although the probe missed it counts as booted, so it is neither started a second time nor taken for shut down.
    const bootWindow = Math.min(BOOT_GRACE_MS, plan ? plan.limits.boot_timeout_sec * 1000 : BOOT_GRACE_MS);
    const gone = new Set<string>();
    for (const r of bootRows(db)) {
      if (!platforms.has(r.platform) || booted.has(r.key) || Date.parse(deps.now()) - Date.parse(r.booted_at) <= bootWindow) continue;
      if (stillRuns(r, deps, deadline)) booted.add(r.key);
      else gone.add(recordId(r));
    }
    const listened = portsWanted ? deps.listening(deadline) : null;
    // What planBoots needs is asked here too: the ports for a console port, and the other platform's running devices for the cap. Those
    // last, since a call can do without them: a tool that hangs must not use up the time of the others.
    const toBoot = plan?.boot ? candidates.filter((d) => simKey(d) && !booted.has(simKey(d)!)) : [];
    const consolePorts = toBoot.some((d) => d.platform === 'android') ? settle(() => listened ?? deps.listening(deadline)) : () => listened ?? new Set<number>();
    const running = new Set(booted);
    const uncounted: Uncounted = new Map();
    for (const p of toBoot.length ? (['ios', 'android'] as const) : []) {
      if (platforms.has(p)) continue;
      try {
        for (const k of deps.booted(new Set([p]), deadline)) running.add(k);
      } catch (e) {
        if (!(e instanceof MachineError) || e.code !== 'probe-failed') throw e;
        // A Mac without the other platform's tool has none of its devices running.
        if ((e.detail as { kind?: string } | undefined)?.kind !== 'missing') uncounted.set(p, e.message);
      }
    }
    return { booted, gone, listening: listened ?? new Set<number>(), running, uncounted, consolePorts };
  };
  const keys = new Set(candidates.flatMap((d) => simKey(d) ?? []));

  return probeAndLock(db, deps, keys, check, probe, ({ booted, gone, listening, running, uncounted, consolePorts }, deps) => {
    const toolBooted = deps.toolBooted?.() ?? new Set<string>();
    const rows = bootRows(db);
    for (const r of rows) {
      const old = gone.has(recordId(r)) && Date.parse(deps.now()) - Date.parse(r.booted_at) > BOOT_GRACE_MS;
      if (old && ![r.resource, r.key].some((n) => get.get(n))) db.prepare('DELETE FROM booted WHERE key = ?').run(r.key);
    }
    const toolKeys = new Set(rows.map((r) => r.key));
    // The leases by which the owner holds a device. leaseOf does not tell that: it misses a lease under an id the device had before a rename in
    // inventory.yaml, and it finds one that is for another device, the one its id has moved from. So the record tells it, and the name only for a
    // lease without one. leavesFree does not fit: a listed id that is the AVD name of this device can name a lease of another one, which keeps
    // this one from others but does not make it the owner's.
    const ownOn = (d: Device) => [...recordedOn(db, d), ...namedOn(db, d).filter((l) => !recordedDevices(db, l.resource).length)].filter((l) => same(l, owner));
    // A device dibs booted itself and nobody holds is free although it runs. So is one that the owner holds, whoever booted it.
    const ours = (d: Device) => toolBooted.has(d.id) || toolKeys.has(simKey(d)!) || ownOn(d).length > 0;
    const runsForSomeoneElse = (d: Device) => booted.has(simKey(d)!) && !ours(d);
    const state = (n: string) => {
      const d = devices.get(n)!;
      const l = leaseOf(n);
      if (runsForSomeoneElse(d) || (l && (!same(l, owner) || ending(db, l, deps)))) return 'held';
      // Not by `l`: a device that has got the id of a lease would come before the one that the lease is for, and the owner would hold both.
      return ownOn(d).some((o) => !ending(db, o, deps)) ? 'mine' : 'free';
    };
    const saved = plan?.saved;
    const emulator = (d: Device) => d.platform === 'android' && d.type === 'sim';
    const several = groups.filter((g) => !g.single);
    // Own lease, then one of `ours`, then a shut-down one: any other device that runs is never free.
    const ranks = new Map(several.flatMap((g) => g.ids).map((n) => {
      const d = devices.get(n)!;
      const s = state(n);
      return [n, s === 'mine' ? 0 : s === 'held' ? null : simKey(d) !== undefined && ours(d) ? 1 : 2] as const;
    }));
    // With a saved state asked for, only an emulator that has one can be the answer, busy or not.
    const usable = (d: Device) => !saved || (emulator(d) && saved.has(d.avd!));
    const choices = several.map((g) => g.ids.filter((n) => !single.includes(n) && ranks.get(n) !== null && usable(devices.get(n)!)).sort((a, b) => ranks.get(a)! - ranks.get(b)!));
    const shared = shareOut(choices, (n) => ranks.get(n) === 0, (i, taken) => {
      const { raw, ids } = several[i]!;
      const rest = ids.filter((n) => !single.includes(n) && !taken.has(n)).map((n) => devices.get(n)!);
      if (saved && !rest.some(emulator)) throw new Error(`--saved is for Android emulators only: "${raw}" names none`);
      if (saved && !rest.some(usable)) throw noState(raw, saved.mode, rest.find(emulator)!.id);
      throw new MachineError('busy', `busy: none of ${raw.split('|').join(', ')} is free`, { resource: raw });
    });
    const named = groups.map((g) => (g.single ? g.ids[0]! : shared[several.indexOf(g)]!));
    // The devices to boot and to record, each under the name of its lease. A lease keeps the name it was taken under, and give and reap
    // look the record up by that name: under a name pinned since, a give would find no device to shut down.
    const nameOf = (n: string) => answerName(db, devices.get(n)!, leaseOf(n));
    const sims = named.map((n) => devices.get(n)!).filter((d) => simKey(d)).map((d) => ({ ...d, id: nameOf(d.id) }));
    const held: Lease[] = [];
    const mine: string[] = []; // the devices the owner holds already, by the names in `sims`
    for (const n of named) {
      const l = leaseOf(n);
      if (!l) continue;
      if (same(l, owner)) mine.push(nameOf(n));
      else held.push(l);
    }
    if (held.length) throw new MachineError('busy', `busy: ${held.map(holder).join(', ')}`, held);

    for (const d of named.map((n) => devices.get(n)!)) {
      if (!runsForSomeoneElse(d)) continue;
      const name = answerName(db, d, undefined); // not nameOf: that can be the owner's lease of the device the id has moved from
      throw new MachineError('booted-without-lease', `${name} is booted without a lease; someone may be using it`, { resource: name });
    }

    // The names of the leases the owner has on each device: after a rename of its id in inventory.yaml also the one under the old id, which
    // `mine` does not name. One in `mine` can be for another device only, the one its id has moved from, also when it has the AVD name of this
    // one: a listed id can be that. So the record tells what a lease holds. One without a record counts under the AVD name or udid only: under
    // an id it has a record, by dropMovedNames at the latest, if it holds a device that dibs booted, but dibs 0.2.2 and older could give the
    // boot record another name than a lease under the AVD name. While a failed call shuts the device down under such a lease, there is no boot
    // to wait for.
    const heldAs = new Map(sims.map((d) => {
      const known = recordedOn(db, d).filter((l) => same(l, owner) && !ending(db, l, deps)).map((l) => l.resource);
      return [d.id, [...mine.filter((n) => n === simKey(d) && !recordedDevices(db, n).length), ...known]];
    }));

    if (saved) {
      for (const d of named.map((n) => devices.get(n)!)) {
        if (!emulator(d)) throw new Error(`--saved is for Android emulators only: ${d.id} is not one`);
        // Before anything is ended or leased.
        if (!saved.has(d.avd!)) throw noState(d.id, saved.mode);
      }
    }

    const now = deps.now();
    if (plan?.boot) planBoots(db, inv, sims, heldAs, booted, running, uncounted, deps, plan, consolePorts, now);
    const out: Lease[] = [];
    const add = (resource: string, base: number | null) => {
      const l = insertLease(db, { resource, owner_type: owner.type, owner_id: owner.id, note, taken_at: now, base_port: base }, deps);
      plan?.created.push(l);
      out.push(l);
    };
    for (const n of named) {
      const name = nameOf(n);
      const l = get.get(name) as Lease | undefined;
      if (l) out.push(l);
      else add(name, null);
      noteDevice(db, name, keyOf(devices.get(n)!));
    }
    // A device dibs booted that is held again is no longer idle.
    for (const d of sims) {
      // A holder's own mark stays when it takes the device again without --boot: another call of it may be restarting it now. The next holder
      // keeps the device as it runs. The mark of a restart does not tell whether the boot before it had finished, so it becomes CHECK_DUE.
      const was = rows.find((r) => r.key === simKey(d))?.due;
      const restart = (heldAs.get(d.id)!.length > 0 && was === RESTART_DUE) || plan?.targets.some((t) => t.restart && t.key === simKey(d));
      const unchecked = was === CHECK_DUE || was === RESTART_DUE || (was === 1 && booted.has(simKey(d)!));
      const due = restart ? RESTART_DUE : unchecked ? CHECK_DUE : 0;
      db.prepare('UPDATE booted SET idle_since = NULL, due = CASE due WHEN ? THEN due ELSE ? END, resource = ? WHERE key = ?').run(START_DUE, due, d.id, simKey(d)!);
    }
    if (plan) plan.rows = bootRows(db).filter((r) => plan.targets.some((t) => t.key === r.key && !t.resume));

    if (portsWanted) {
      const used = (p: number) => !!get.get(`port:${p}`) || listening.has(p);
      const own = db.prepare('SELECT * FROM leases WHERE owner_type = ? AND owner_id = ?').all(owner.type, owner.id) as Lease[];
      const bases = basePorts(heldPorts(own), offsets).slice(0, bare);
      out.push(...bases.map((p) => get.get(`port:${p}`) as Lease));
      const derived = (base: number) => offsets.map((k) => base + k);
      for (let p = inv.ports.from; p <= inv.ports.to && bases.length < bare; p++) {
        // A new first base must leave room for its derived ports, and no other base may be one of them: they are for another purpose.
        if (used(p) || (bases.length ? derived(bases[0]!).includes(p) : derived(p).some((d) => d > 65535 || used(d)))) continue;
        add(`port:${p}`, null);
        bases.push(p);
      }
      if (bases.length < bare) throw new MachineError('no-free-port', `no free port in ${inv.ports.from}-${inv.ports.to}${offsets.length ? ` with ${offsets.map((k) => `+${k}`).join(', ')} free too` : ''}`);
      for (const d of derived(bases[0]!)) {
        const r = `port:${d}`;
        const l = get.get(r) as Lease | undefined;
        if (l && !same(l, owner)) throw new MachineError('busy', `busy: ${holder(l)}`, [l]);
        if (l && l.base_port !== bases[0]) throw new MachineError('no-free-port', `you hold ${r} for another purpose, so it cannot be the port ${d - bases[0]!} above port:${bases[0]}: give one of them back, or ask for another offset`);
        if (d > 65535) throw new MachineError('no-free-port', `there is no port ${d}, ${d - bases[0]!} above your port:${bases[0]}: give that port back, or ask for a smaller offset`);
        if (!l && listening.has(d)) throw new MachineError('no-free-port', `port ${d} is in use by a process outside dibs`);
        if (l) out.push(l);
        else add(r, bases[0]!);
      }
    }
    noteCall(db, out, plan, now, deps);
    return out;
  });
}

// Decides which of the leased simulators and emulators must be booted, refuses a boot past the cap or the memory
// budget, and writes a row per target (with an emulator's console port) so the boot is accounted for from its start.
function planBoots(
  db: DatabaseSync, inv: Inventory, sims: Device[], heldAs: Map<string, string[]>, booted: Set<string>, probed: Set<string>, uncounted: Uncounted, deps: Deps,
  plan: BootPlan, listening: () => Set<number>, now: string,
): void {
  // A device whose row is within its boot window may still be booting for an earlier call of this owner (a retry after a
  // command timeout): wait for it instead of starting it a second time. An emulator that already runs and that this owner did
  // not hold before this take was used by the holder before, whose apps still run in it: that one is restarted.
  // A row whose shutdown has begun (due 1) is no boot in progress: without a running device it counts for nothing here.
  const rows = new Map(bootRows(db).filter((r) => r.due !== 1 || booted.has(r.key)).map((r) => [r.key, r]));
  const age = (r: { booted_at: string }) => Date.parse(now) - Date.parse(r.booted_at);
  const planned = new Set<string>();
  for (const d of sims) {
    const r = rows.get(simKey(d)!);
    if (plan.saved) {
      const target = savedTarget(db, d, r, heldAs.get(d.id)!, booted.has(simKey(d)!), !!r && r.due !== START_DUE && age(r) < plan.limits.boot_timeout_sec * 1000, plan.saved.mode, plan.call, deps);
      if (target) {
        planned.add(target.key);
        plan.targets.push(target);
      }
      continue;
    }
    if (!r || r.due === START_DUE) continue;
    const young = age(r) < plan.limits.boot_timeout_sec * 1000;
    const left = r.due === RESTART_DUE || (young && d.platform === 'android' && booted.has(r.key) && !heldAs.get(d.id)!.length);
    const unfinished = booted.has(r.key) && (r.due === 1 || r.due === CHECK_DUE);
    if (!left && !unfinished && !(young && (d.platform === 'android' || booted.has(r.key)))) continue;
    planned.add(r.key);
    plan.targets.push({ resource: d.id, platform: r.platform, key: r.key, serial: r.serial, port: r.port, ...(left ? { restart: true } : { resume: true }) });
  }
  const todo = sims.filter((d) => !booted.has(simKey(d)!) && !planned.has(simKey(d)!));
  plan.uncounted = todo.length ? uncounted : undefined;
  if (todo.length === 0) return;
  // Of a platform that could not be counted, every device that dibs booted and has not seen end counts as running.
  const running = new Set([...probed, ...bootRows(db).filter((r) => uncounted.has(r.platform) && r.due !== START_DUE).map((r) => r.key)]);
  const platformOf = new Map(inv.devices.flatMap((d) => (simKey(d) ? [[simKey(d)!, d.platform] as const] : [])));
  const count: Running = { ios: 0, android: 0 };
  for (const k of running) count[platformOf.get(k) ?? (UUID.test(k) ? 'ios' : 'android')]++;
  // Boots still in progress (a row, not yet reported by simctl or adb) count too, or two calls a few seconds apart both pass.
  const todoKeys = new Set(todo.map((d) => simKey(d)!));
  for (const r of rows.values()) if (!running.has(r.key) && !todoKeys.has(r.key) && age(r) < BOOT_GRACE_MS) count[r.platform]++;
  const adding: Running = { ios: todo.filter((d) => d.platform === 'ios').length, android: todo.filter((d) => d.platform === 'android').length };
  checkCapacity(plan.limits, count, adding, plan.totalBytes, uncounted);
  const claimed = new Set(bootRows(db).flatMap((r) => (r.port === null ? [] : [r.port, r.port + 1])));
  const insert = db.prepare('INSERT OR REPLACE INTO booted (key, resource, platform, serial, port, booted_at, idle_since, due) VALUES (?, ?, ?, ?, ?, ?, NULL, ?)');
  for (const d of todo) {
    let port: number | null = null;
    if (d.platform === 'android') {
      port = freeConsolePort(listening(), claimed);
      if (port === null) throw new MachineError('no-free-port', `no free emulator console port in ${CONSOLE_PORTS.from}-${CONSOLE_PORTS.to}`);
      claimed.add(port).add(port + 1);
    }
    const serial = port === null ? null : `emulator-${port}`;
    // Another call may have started this simulator a moment ago, before simctl reports it. It is booted again, which simctl allows,
    // but until then the row stays the one of that boot: a call that fails first ends or drops only boots of its own.
    const r = rows.get(simKey(d)!);
    const booting = r && r.due !== START_DUE && age(r) < plan.limits.boot_timeout_sec * 1000;
    insert.run(simKey(d)!, d.id, d.platform, serial, port, booting ? r.booted_at : now, booting ? 0 : START_DUE);
    plan.targets.push({ resource: d.id, platform: d.platform, key: simKey(d)!, serial, port });
  }
}

// What --saved does with an emulator that runs or is being started; null: it boots from its state like any other. Every call restores it
// again. A restore another call of this owner is still making is joined, and while a run or a boot of the owner uses the emulator
// otherwise, the call is busy: a restart would take it from under them. A run that surrounds this call (deps.runs) is waiting for it.
function savedTarget(
  db: DatabaseSync, d: Device, r: BootRow | undefined, heldAs: string[], running: boolean, starting: boolean, mode: Mode, call: string | undefined, deps: Deps,
): BootTarget | null {
  if (!running && !starting && r?.due !== RESTART_DUE) return null;
  const others = heldAs.flatMap((lease) => otherCalls(db, lease, call, deps).filter((c) => !deps.runs?.includes(c.call)).map((c) => ({ ...c, lease })));
  if (others.length) {
    const target = r && { resource: d.id, platform: r.platform, key: r.key, serial: r.serial, port: r.port };
    const booting = others.every(boots);
    const start = r && startOf(db, r);
    if (target && booting && starting && start?.mode === mode && start.restored === RESTORING) return { ...target, resume: true };
    // Planned and not started yet: of the calls that restart it, endLeftRunning lets one.
    if (target && booting && r.due === RESTART_DUE) return { ...target, restart: true };
    const l = db.prepare('SELECT * FROM leases WHERE resource = ?').get(others[0]!.lease) as Lease;
    throw new MachineError('busy', `busy: ${holder(l)} is used by another dibs run or boot of its owner`, [l]);
  }
  // Listed by adb or not, an emulator marked for a restart may still be ending: endLeftRunning waits for that.
  if (!running && r?.due !== RESTART_DUE) {
    // Its dibs was killed just after the start: a second start would leave the first emulator without a record.
    if (starting) {
      const l = db.prepare('SELECT * FROM leases WHERE resource = ?').get(d.id) as Lease | undefined;
      throw new MachineError('busy', `busy: ${d.id} was started a moment ago and adb does not list it yet`, l ? [l] : []);
    }
    return null;
  }
  if (!r || r.due === START_DUE) {
    throw new MachineError('boot-failed', `${d.id} runs and dibs did not start it, so it does not restart it from its saved state: shut it down first`, { resource: d.id });
  }
  return { resource: d.id, platform: r.platform, key: r.key, serial: r.serial, port: r.port, restart: true };
}

// `take --wait`: the same call again until it stops being busy or the time is up. No queue: whoever calls first after
// a give wins, as with a plain take. A busy answer is retried, and a locked registry, which another try can find free; a probe
// error or a refusal is final.
export async function takeWaiting(
  attempt: () => Lease[], waitSec: number, sleepMs: (ms: number) => Promise<void>, nowMs: () => number = Date.now,
): Promise<Lease[]> {
  const deadline = nowMs() + waitSec * 1000;
  for (;;) {
    try {
      return attempt();
    } catch (e) {
      if (!(e instanceof MachineError) || (e.code !== 'busy' && e.code !== 'registry-locked') || nowMs() >= deadline) throw e;
    }
    await sleepMs(Math.min(1000, Math.max(0, deadline - nowMs())));
  }
}

// Owner gives back its own leases; no resources means all of them (the `if: always()` step of a run).
// `force` is the human releasing a lease of an unknown owner when its owner cannot give it back. Without an owner, a name that dibs list shows
// means that lease, also when the id has moved to a device under another lease.
// An id that holds no lease is an error and nothing is released: a typo must not pass for success.
// `namesOf`: every name of the devices a word names or matches. A lease is found by the devices recorded with it, since its name can stand for
// another device by now, and by its own name only when it has none recorded.
// A word that leaves the choice to dibs, such as a class or `port`, means only leases of the owner. When more of them match than the words
// name, nothing is released: the one that dibs would pick can be the device its owner still works on. The same holds for a lease of several
// devices (LEASED_DEVICES) when the words are not its name and reach only some of them: all its devices would go.
export function give(db: DatabaseSync, owner: Owner | null, resources: string[], force: boolean, namesOf: (word: string) => string[] = () => []): Lease[] {
  return tx(db, () => {
    const get = db.prepare('SELECT * FROM leases WHERE resource = ?');
    let targets: Lease[];
    if (resources.length === 0) {
      if (!owner || force) throw new Error('name the resources, or an owner without --force');
      targets = db.prepare('SELECT * FROM leases WHERE owner_type = ? AND owner_id = ?').all(owner.type, owner.id) as Lease[];
    } else {
      const mine = (l: Lease) => !!owner && same(l, owner);
      const leases = db.prepare('SELECT * FROM leases ORDER BY resource').all() as Lease[];
      const asked = new Set(resources); // the words, with every name they stand for
      const matches = (word: string): Lease[] => {
        const names = namesOf(word);
        for (const n of names) asked.add(n);
        return leases.filter((l) => {
          const devices = recordedDevices(db, l.resource);
          const known = devices.length ? devices : [l.resource];
          return known.some((n) => names.includes(n));
        });
      };
      const choose = (word: string): Lease[] => {
        const own = leases.filter(mine);
        if (isGroupSelector(word)) return matches(word).filter(mine);
        const above = PORT_PLUS.exec(word)?.[1];
        return own.filter((l) => l.resource.startsWith('port:') && l.base_port === (above === undefined ? null : Number(l.resource.slice(5)) - Number(above)));
      };
      // The stored name first. When another owner has that lease, the id can have moved to a device of the caller: then the caller's own, as dibs
      // save finds it. Only inventory.yaml tells that, and a broken one must not stop the give of a port, or of a caller that holds no device.
      // One device can be leased under two names (a pin added over a listed device): then the caller's own too.
      const holdsDevice = !!owner && holdings(db, owner).length > 0;
      const found = resources.map((r) => {
        const stored = get.get(r) as Lease | undefined;
        if (!stored && isChoice(r)) return choose(r);
        if (stored && (mine(stored) || !holdsDevice || r.startsWith('port:'))) return [stored];
        const all = matches(r);
        const own = all.filter(mine);
        return own.length ? own : stored ? [stored] : all;
      });
      const unknown = resources.filter((_, i) => !found[i]!.length);
      if (unknown.length) {
        const why = !unknown.some(isChoice) ? '' : owner ? ' (a class, tag, a|b or port word means only leases of your own)' : ' (with --force, name the device or port itself)';
        throw new MachineError('unknown-lease', `no lease on: ${unknown.join(', ')}${why}`, { resources: unknown });
      }
      targets = [...new Map(found.flat().map((l) => [l.resource, l])).values()];
      // Each lease that is not named itself needs a word of its own among those that match it. A word is passed on when its lease has another.
      const named = new Set(found.flatMap((ls, i) => (isChoice(resources[i]!) ? [] : ls.map((l) => l.resource))));
      const wordsFor = (lease: string) => resources.flatMap((r, i) => (isChoice(r) && found[i]!.some((l) => l.resource === lease) ? [i] : []));
      const leaseOf = new Map<number, string>(); // index of a word -> the lease it stands for
      const fits = (lease: string, tried: Set<number>): boolean => wordsFor(lease).some((i) => {
        if (tried.has(i)) return false;
        tried.add(i);
        const other = leaseOf.get(i);
        if (other !== undefined && !fits(other, tried)) return false;
        leaseOf.set(i, lease);
        return true;
      });
      const extra = targets.find((l) => !named.has(l.resource) && !fits(l.resource, new Set()));
      if (extra) {
        const i = wordsFor(extra.resource)[0]!;
        const open = found[i]!.map((l) => l.resource).filter((r) => !named.has(r));
        throw new Error(`"${resources[i]}" matches ${open.length} leases of yours: ${open.join(', ')}. Name the ones to give back.`);
      }
      if (!force) {
        const foreign = targets.filter((l) => !mine(l));
        if (foreign.length) throw new MachineError('not-owner', `not yours: ${foreign.map(holder).join(', ')}`, foreign);
      }
      for (const l of targets) {
        const unasked = resources.includes(l.resource) ? [] : recordedDevices(db, l.resource).filter((k) => !asked.has(k));
        if (unasked.length) throw new Error(`the lease ${l.resource} also holds ${unasked.join(', ')}: name ${l.resource} to give back all its devices`);
      }
    }
    return drop(db, targets);
  });
}

export function list(db: DatabaseSync, deps: Pick<Deps, 'pathExists' | 'processStart' | 'processStarts'>): Lease[] {
  const known = withStarts(db, deps);
  return tx(db, () => {
    sweep(db, known);
    return db.prepare('SELECT * FROM leases ORDER BY resource').all() as Lease[];
  });
}

// Inventory devices with their lease, null when free: a caller picks free ids of a platform, then takes one.
export function devices(db: DatabaseSync, inv: Inventory, deps: Pick<Deps, 'pathExists' | 'processStart' | 'processStarts'>): (Device & { lease: Lease | null })[] {
  const known = withStarts(db, deps);
  return tx(db, () => {
    sweep(db, known);
    return inv.devices.map((d) => ({ ...d, lease: deviceLease(db, d) ?? null }));
  });
}

export function prune(db: DatabaseSync, deps: Pick<Deps, 'pathExists' | 'processStart' | 'processStarts'>): Lease[] {
  const known = withStarts(db, deps);
  return tx(db, () => sweep(db, known));
}

// Leases a simulator or emulator that is already running without one, for the owner: the device is not touched.
export function adopt(db: DatabaseSync, inv: Inventory, owner: Owner, id: string, deps: Deps): Lease {
  const d = resolve(inv.devices, id)[0];
  if (!d) throw new MachineError('unknown-resource', `"${id}" is not a known device`, { resource: id });
  id = d.id;
  const key = simKey(d);
  if (!key) throw new MachineError('not-booted', `${id} is a physical device: take it, there is nothing to adopt`, { resource: id });
  const leaseOf = () => leaseOn(db, d, owner);
  const check = (deps: Deps) => {
    sweep(db, deps);
    const l = leaseOf();
    if (l && (!same(l, owner) || ending(db, l, deps))) throw new MachineError('busy', `busy: ${holder(l)}${same(l, owner) ? ' is being shut down' : ''}`, [l]);
  };
  const probe = () => (leaseOf() ? null : deps.booted(new Set([d.platform]), probeDeadline()));
  return probeAndLock(db, deps, new Set([key]), check, probe, (booted, deps) => {
    const l = leaseOf();
    const name = answerName(db, d, l);
    if (l) {
      // The answer says that the holder keeps the device as it runs, so no reap may end it from here on, nor a call under this lease that fails.
      db.prepare('UPDATE booted SET idle_since = NULL, due = ? WHERE key = ? AND due = 1').run(CHECK_DUE, key);
      answer(db, l.resource, deps);
    }
    if (l?.resource === name) {
      noteDevice(db, name, key);
      return l;
    }
    if (!l) {
      if (!booted) return null; // the device had a lease when the probe was due, and it is gone now
      if (!booted.has(key)) throw new MachineError('not-booted', `${id} is not booted: take it instead`, { resource: id });
    }
    const adopted = insertLease(db, { resource: name, owner_type: owner.type, owner_id: owner.id, note: 'adopted', taken_at: deps.now(), base_port: null }, deps);
    noteDevice(db, name, key);
    // Adopted as it runs: a restart left due would end the owner's work, and a shutdown left due or an old idle time would cut short
    // the idle time that starts at its give. Neither mark tells whether the device has booted, so CHECK_DUE takes its place.
    // The record takes the lease's name, or reap finds no lease on a device pinned after its boot.
    // Under a lease the owner has already, the record stays with that one: another call of the owner may be restarting the device.
    if (!l) db.prepare('UPDATE booted SET idle_since = NULL, due = CASE WHEN due IN (1, ?, ?) THEN ? ELSE 0 END, resource = ? WHERE key = ?').run(RESTART_DUE, CHECK_DUE, CHECK_DUE, name, key);
    return adopted;
  });
}
