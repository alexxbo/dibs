import type { DatabaseSync } from 'node:sqlite';
import { totalmem } from 'node:os';
import { join } from 'node:path';
import type { Limits } from './inventory.ts';
import { ENDING_MS, probeDeadline, type Platform } from './devices.ts';
import { MachineError } from './errors.ts';
import { deadLeases, endCall, ending, holds, noteDevice, sweep, tx, withStarts, type Deps, type Lease, type Uncounted } from './registry.ts';
import { processOwnerId, processStart } from './owner.ts';
import { noteStart, type Mode } from './saved.ts';
import { SHUTDOWN_SEC, killEmulator, notGone, shutdownDevice, unkillable, waitUntilGone, type BootIo, type BootTarget, type ShutdownResult } from './boot.ts';

// How a boot is about to be made, see noteStart.
export type Start = { mode: Mode; restored: boolean };

// A device dibs booted. The row is written before the boot starts, so a crash in between leaves a trace that `reap` and
// `doctor` read instead of a simulator nobody can account for. `idle_since` is null while someone holds the lease.
export type BootRow = { key: string; resource: string; platform: Platform; serial: string | null; port: number | null; booted_at: string; idle_since: string | null; due: number };

export const rowOf = (r: BootRow): BootTarget => ({ resource: r.resource, platform: r.platform, key: r.key, serial: r.serial, port: r.port });

// A row of a device that is not running is dropped, but not while its boot may still be in progress.
export const BOOT_GRACE_MS = 10 * 60_000;

// `due` of a running emulator the take must not get as it is: its last holder left it, or --saved starts it from its state. It stays until the restart has
// begun, so a take killed before that restarts it when it is run again.
export const RESTART_DUE = 2;

// `due` of a device a take has recorded but no call has started. Nobody waits for it: a take that needs the device plans its boot
// again, and of several calls of one owner the first to reach it starts it.
export const START_DUE = 3;

// `due` of a device whose boot no call has seen to finish: from the start of that boot, so that a dibs killed during it leaves the mark, and of
// one that a take or an adopt got although its shutdown had failed or the restart for the holder before was still due. Its holder keeps it as
// it runs, so no reap ends it, but `take --boot` answers with it only once it has booted. The mark stays until then, whoever holds the device.
export const CHECK_DUE = 4;

// `simctl` reads these two words as many devices at once, so a row of leases.db with one as its key is no record of a device: dibs never
// acts on it.
const ROWS = "SELECT * FROM booted WHERE key NOT IN ('all', 'booted')";
export const bootRows = (db: DatabaseSync): BootRow[] => db.prepare(`${ROWS} ORDER BY booted_at`).all() as BootRow[];

const putRow = (db: DatabaseSync, r: BootRow): void => {
  db.prepare('INSERT OR REPLACE INTO booted (key, resource, platform, serial, port, booted_at, idle_since, due) VALUES (?, ?, ?, ?, ?, ?, ?, ?)').run(
    r.key, r.resource, r.platform, r.serial, r.port, r.booted_at, r.idle_since, r.due,
  );
};

// hw.memsize, which is what Node reports as total memory on macOS.
export const memoryBudgetGb = (l: Limits, totalBytes = totalmem()): number => l.memory_budget_gb ?? totalBytes / 2 ** 30 / 2;

export type Running = { ios: number; android: number };

const DEVICES = { ios: 'simulators', android: 'emulators' };
// What to tell the caller when a platform's running devices could not be counted.
export const capWarnings = (uncounted: Uncounted = new Map()): string[] =>
  [...uncounted].map(([p, why]) => `the cap counts only the ${DEVICES[p]} that dibs booted, not others that may run: ${why}`);

// Refuses a boot that would pass the cap or the memory budget. Running devices count whoever booted them.
export function checkCapacity(l: Limits, running: Running, adding: Running, totalBytes = totalmem(), uncounted?: Uncounted): void {
  const after = { ios: running.ios + adding.ios, android: running.android + adding.android };
  const count = after.ios + after.android;
  const gb = after.ios * l.cost_gb.ios + after.android * l.cost_gb.android;
  const budget = memoryBudgetGb(l, totalBytes);
  const detail = { running, adding, max_booted: l.max_booted, memory_gb: gb, memory_budget_gb: budget };
  const refuse = (why: string) => new MachineError('capacity', [why, ...capWarnings(uncounted)].join('; '), detail);
  if (count > l.max_booted) throw refuse(`booting would run ${count} simulators and emulators; the cap is ${l.max_booted}`);
  if (gb > budget) throw refuse(`booting would count ${gb} GB of devices; the memory budget is ${budget} GB`);
}

// One `adb devices` answer can leave out a running emulator, and a record dropped for that leaves the emulator running for good. So adb is
// asked again, and then the console port: a running emulator holds it and its adb port, unless adb names another emulator there now.
// A probe that cannot answer throws: the caller decides what that means. simctl lists every simulator, so its answer needs no second one.
export function stillRuns(r: BootRow, deps: Pick<Deps, 'listening' | 'emulators'>, deadline: number): boolean {
  if (r.platform !== 'android' || r.port === null) return false;
  const emulators = deps.emulators?.(deadline);
  if (emulators?.has(r.key)) return true;
  if (emulators && [...emulators.values()].includes(r.serial!)) return false;
  const ports = deps.listening(deadline);
  return ports.has(r.port) || ports.has(r.port + 1);
}

export const markIdle = (db: DatabaseSync, resources: string[], now: string): void => {
  const mark = db.prepare('UPDATE booted SET idle_since = ? WHERE resource = ? AND idle_since IS NULL');
  for (const r of resources) mark.run(now, r);
};

// This process as a lease owner. Where a sandbox blocks `ps` the start time stays empty, and sweep judges the owner by its
// pid alone. ps is asked once, at the first call: whoever may need the answer under the write lock calls this before it.
let self: string | undefined;
export const thisProcess = (): string => {
  if (self === undefined) {
    try {
      self = processOwnerId(process.pid, processStart(process.pid) ?? '');
    } catch {
      self = processOwnerId(process.pid, '');
    }
  }
  return self;
};

const CLAIM_NOTE = 'dibs is shutting it down';

// Leases a device nobody holds to this process until shutdownRows has ended it: a take in that time is busy, which --wait
// retries. Running with neither lease nor row, it would look like a device someone else booted. The row is due from here
// on, so when this process is killed the next reap finishes the shutdown. Inside a transaction: call thisProcess before it.
export function claimForShutdown(db: DatabaseSync, r: BootRow, now: string): void {
  putRow(db, { ...r, idle_since: now, due: 1 });
  db.prepare("INSERT INTO leases (resource, owner_type, owner_id, note, taken_at) VALUES (?, 'process', ?, ?, ?)").run(r.resource, thisProcess(), CLAIM_NOTE, now);
  noteDevice(db, r.resource, r.key);
}

// One lease can have held several devices, see LEASED_DEVICES in registry.ts. Then each goes by its udid or AVD name: it needs a lease of its
// own until it is down, and the answer has to tell them apart.
// A device whose shutdown failed can also be leased by its udid or AVD name. It keeps the name of the ended lease, or reap would not try again
// before that other lease ends. Two such devices share one name: a caller claims the first and leaves the next to a later reap.
const namedApart = (db: DatabaseSync, rows: BootRow[]): BootRow[] => {
  const lease = db.prepare('SELECT 1 FROM leases WHERE resource = ?');
  return rows.map((r) => (rows.some((x) => x !== r && x.resource === r.resource) && !lease.get(r.key) ? { ...r, resource: r.key } : r));
};

// After a give: the devices dibs booted that nobody holds now. With keep they stay running and start their idle time;
// otherwise they are claimed and returned for shutdown. A lease taken again in between keeps its devices.
export function afterGive(db: DatabaseSync, given: Lease[], keep: boolean, now: string): BootRow[] {
  return tx(db, () => {
    const out: BootRow[] = [];
    const lease = db.prepare('SELECT 1 FROM leases WHERE resource = ?');
    const rows = db.prepare(`${ROWS} AND resource = ?`);
    for (const l of given) {
      if (lease.get(l.resource)) continue;
      if (keep) markIdle(db, [l.resource], now);
      else {
        for (const r of namedApart(db, rows.all(l.resource) as BootRow[])) {
          if (lease.get(r.resource)) continue;
          claimForShutdown(db, r, now);
          out.push(r);
        }
      }
    }
    return out;
  });
}

// Gives up what this process has claimed for shutdowns whose end it could not write. The rows stay due, so the next reap ends the devices.
export function dropClaims(db: DatabaseSync, deps: Pick<Deps, 'processStart' | 'processStarts'>): void {
  const me = thisProcess();
  if (!db.prepare("SELECT 1 FROM leases WHERE owner_type = 'process' AND owner_id = ? UNION SELECT 1 FROM open_calls WHERE call = ?").get(me, me)) return;
  const known = withStarts(db, deps);
  tx(db, () => {
    db.prepare("DELETE FROM leases WHERE owner_type = 'process' AND owner_id = ?").run(me);
    endCall(db, db.prepare('SELECT leases.* FROM leases JOIN open_calls USING (resource) WHERE call = ?').all(me) as Lease[], me, known);
  });
}

// Each device keeps its claim until it is down. `simctl shutdown` answers then, but `adb emu kill` answers while the emulator still runs, and
// a take in that time could not start it again. All are told to end before the first wait, so several emulators take no longer than one.
// `waitSec`: 0 for a caller that has waited already. `freed` runs in the transaction that writes the end of a shutdown.
// A shutdown that failed keeps its row and marks it due, so the next reap tries again whatever limits.idle_minutes is.
// A row that is no longer due is a new holder's, who took the device after `give --force` had dropped this claim.
export function shutdownRows(db: DatabaseSync, rows: BootRow[], io: BootIo, now: string, waitSec = SHUTDOWN_SEC, freed: (r: BootRow) => void = () => {}): ShutdownResult[] {
  const finish = (r: BootRow, res: ShutdownResult): ShutdownResult => {
    tx(db, () => {
      const newer = bootRows(db).some((x) => x.key === r.key && x.due !== 1);
      if (!newer && res.ok) db.prepare('DELETE FROM booted WHERE key = ?').run(r.key);
      else if (!newer) putRow(db, { ...r, idle_since: now, due: 1 });
      db.prepare("DELETE FROM leases WHERE resource = ? AND owner_type = 'process' AND owner_id = ?").run(r.resource, thisProcess());
      freed(r);
    });
    return res;
  };
  const told = rows.map((r) => {
    const res = shutdownDevice(rowOf(r), io);
    return { r, res: res.ok && r.platform === 'android' ? null : finish(r, res) };
  });
  const deadline = io.now() + waitSec * 1000;
  return told.map(({ r, res }) => res ?? finish(r, waitUntilGone(rowOf(r), io, deadline)));
}

// Claims the boot of a device this call has planned, and returns its row. Null when another call that shares the lease has started it
// since: that boot is waited for. Another call may also have planned it again, or dropped the row when it failed; this one starts it all
// the same. Only the lease says whether the device is still this call's to start. A device another call failed to boot and could not
// end (due 1) is no boot to wait for: this call fails too, and the next take ends the device first.
export function claimBoot(db: DatabaseSync, t: BootTarget, own: Lease[], planned: BootRow | undefined, now: string, start?: Start): BootRow | null {
  const failed = (why: string) => new MachineError('boot-failed', `${t.resource} was not started: ${why}`, { resource: t.resource });
  return tx(db, () => {
    if (!holds(db, [t.resource, t.key], own)) throw failed('its lease is gone');
    const r = bootRows(db).find((x) => x.key === t.key);
    if (r?.due === 1) throw failed('another call gave up on it');
    if (r && r.due !== START_DUE && r.booted_at !== planned?.booted_at) return null;
    const { serial, port } = r ?? t;
    const next = { key: t.key, resource: t.resource, platform: t.platform, serial, port, booted_at: now, idle_since: null, due: CHECK_DUE };
    putRow(db, next);
    // In the same transaction: a call that finds the start claimed must also find how it was made.
    if (start && t.platform === 'android') noteStart(db, next, start.mode, start.restored);
    return next;
  });
}

// A call has seen the boot of `r` finish. By its time: a boot that another call has started since keeps its mark.
export const noteBooted = (db: DatabaseSync, r: BootRow): void => tx(db, () => {
  db.prepare('UPDATE booted SET due = 0 WHERE key = ? AND booted_at = ? AND due = ?').run(r.key, r.booted_at, CHECK_DUE);
});

// Ends a running emulator that a take restarts (RESTART_DUE) and claims the boot that follows on the same console port: the claimed row is
// returned. Two calls that share one lease can both be here (a retry while the first call still runs), so only one claims it;
// the other gets null and waits for that boot.
export async function endLeftRunning(db: DatabaseSync, t: BootTarget, own: Lease[], io: BootIo, now: () => string, timeoutSec = 60, start?: Start): Promise<BootRow | null> {
  // With --saved the emulator may be one the caller holds itself, so the message names no last holder.
  const unended = start?.restored ? `${t.resource} was running and could not be ended for a start from its saved state` : `the last holder left ${t.resource} running and it could not be ended`;
  const failed = (why: string) => new MachineError('boot-failed', `${unended}: ${why}`, { resource: t.resource });
  const unclaimed = (): BootRow | null => {
    const r = bootRows(db).find((x) => x.key === t.key);
    if (!r || r.due === 1) throw failed('another call gave up on it');
    if (!holds(db, [t.resource, t.key], own)) throw failed('its lease is gone');
    return r.due === RESTART_DUE ? r : null;
  };
  const asked = unclaimed();
  if (!asked) return null;
  const left = unkillable(t, io);
  // Under the lock, so no call claims the boot between the check and the kill: the new emulator has the same serial. It is the only
  // tool dibs runs there, so it gets no more than two seconds.
  const res = tx(db, (): ShutdownResult | null => {
    const r = unclaimed();
    if (r && r.booted_at !== asked.booted_at) return { resource: t.resource, ok: false, error: 'another call has started it again' };
    return r && (left ?? killEmulator(t, io, 2000));
  });
  if (!res) return null;
  // Another call of this holder may have ended it already, and then it answers no kill: only one still there later is a failure.
  const deadline = io.now() + (res.ok ? timeoutSec * 1000 : ENDING_MS);
  for (;;) {
    const why = notGone(t, io);
    const claim = tx(db, () => {
      const left = unclaimed();
      if (!left || why !== null) return left;
      const next = { ...left, booted_at: now(), idle_since: null, due: CHECK_DUE };
      putRow(db, next);
      if (start) noteStart(db, next, start.mode, start.restored);
      return next;
    });
    if (claim?.due !== RESTART_DUE) return claim;
    if (io.now() >= deadline) throw failed(res.error ?? `${t.serial} was not seen to end within ${timeoutSec}s: ${why}`);
    await io.sleep(500);
  }
}

// Shuts down what dibs booted and nobody has held for idle_minutes, and what is left of a failed boot; drops rows of devices that no longer run.
// `running` is the set of keys the platform tools report; a platform not in `probed` is not judged.
export function reap(
  db: DatabaseSync, l: Limits, running: Set<string>, probed: Set<Platform>, io: BootIo, now: string, deps: Pick<Deps, 'pathExists' | 'processStart' | 'processStarts' | 'listening' | 'emulators'>,
): ShutdownResult[] {
  // Every tool is asked before the write lock. Under it, the answer of a second look serves only for the boot it was made for.
  thisProcess();
  const known = withStarts(db, deps);
  const lease = db.prepare('SELECT * FROM leases WHERE resource = ?');
  const under: Lease[] = []; // the leases that stay while their device is ended
  const apart = new Map<string, string>(); // the names their devices go by in the answer; a record keeps that of its lease, or no later call finds it
  const isUnlisted = (r: BootRow) => probed.has(r.platform) && !running.has(r.key) && Date.parse(now) - Date.parse(r.booted_at) > BOOT_GRACE_MS;
  const deadline = probeDeadline(); // one budget for all second looks
  // For a record to be dropped, "cannot tell" is not "gone".
  const mayRun = (r: BootRow) => {
    try {
      return stillRuns(r, deps, deadline);
    } catch (e) {
      if (e instanceof MachineError && e.code === 'probe-failed') return true;
      throw e;
    }
  };
  const boot = (r: BootRow) => `${r.key} ${r.booted_at}`;
  const dead = new Set(deadLeases(db, known, probed).map((d) => d.resource));
  const gone = new Set(bootRows(db).filter((r) => isUnlisted(r) && (dead.has(r.resource) || !lease.get(r.resource)) && !mayRun(r)).map(boot));
  const claimed = tx(db, () => {
    sweep(db, { ...known, now: () => now }, probed); // a dead owner's device starts its idle time here, for callers that never take
    const out: BootRow[] = [];
    // Of the leased devices, one whose boot and shutdown both failed: its owner had the lease before that boot, so the lease stays, with a note
    // that makes a take busy until the device is down. Not while another call shuts it down: a second shutdown could end its next boot.
    const note = db.prepare('INSERT INTO open_calls (resource, call, since, gives) VALUES (?, ?, ?, 0)');
    const rows = bootRows(db);
    const names = namedApart(db, rows);
    for (const [i, r] of rows.entries()) {
      const held = lease.get(r.resource) as Lease | undefined;
      if (!held || r.due !== 1 || !probed.has(r.platform) || held.note === CLAIM_NOTE || ending(db, held, known)) continue;
      note.run(r.resource, thisProcess(), now);
      under.push(held);
      apart.set(r.key, names[i]!.resource);
      out.push(r);
    }
    // Nobody holds it and no idle time runs: whatever should have started one did not get there, and nothing else would ever end it.
    db.prepare('UPDATE booted SET idle_since = ? WHERE idle_since IS NULL AND resource NOT IN (SELECT resource FROM leases)').run(now);
    for (const r of namedApart(db, bootRows(db).filter((x) => !lease.get(x.resource)))) {
      if (!probed.has(r.platform) || lease.get(r.resource)) continue;
      const idle = r.idle_since !== null && ((l.idle_minutes > 0 && Date.parse(now) - Date.parse(r.idle_since) >= l.idle_minutes * 60_000) || r.due === 1);
      const unlisted = isUnlisted(r);
      if (gone.has(boot(r))) db.prepare('DELETE FROM booted WHERE key = ?').run(r.key);
      // One that runs although adb does not list it cannot be killed by its serial now: a later pass gets it. But one whose shutdown has
      // begun is ending: it is claimed again and waited for, or it would be free before its port is.
      else if (idle && (!unlisted || r.due === 1)) {
        claimForShutdown(db, r, now);
        out.push(r);
      }
    }
    return out;
  });
  // By endCall, because a dibs run of the owner that ended meanwhile has left it to this call to give the lease back.
  const shut = shutdownRows(db, claimed, io, now, SHUTDOWN_SEC, (r) => endCall(db, under.filter((h) => h.resource === r.resource), thisProcess(), known));
  return shut.map((s, i) => ({ ...s, resource: apart.get(claimed[i]!.key) ?? s.resource }));
}

export const emulatorLog = (home: string, avd: string) => join(home, `emulator-${avd}.log`);
