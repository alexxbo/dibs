import type { DatabaseSync } from 'node:sqlite';
import type { Inventory } from './inventory.ts';
import { MachineError } from './errors.ts';
import { probeDeadline, simKey, type Platform } from './devices.ts';
import { bootRows, markIdle } from './lifecycle.ts';
import { slots, type Slot } from './pools.ts';
import { abandoned, answerName, deviceLease, drop, sweep, tx, unleased, withStarts, type Deps, type Lease } from './registry.ts';

// A run lease should end with its run's `give --run`; a human lease with the human's give; a checkout lease with the give of
// whoever works there. None has a timeout, so doctor only points at the old ones.
export const RUN_MAX_HOURS = 24;
export const HUMAN_MAX_HOURS = 24;
// A slot ends with its command. An older one is a command that hangs, or stands on a pid that another program has now.
export const SLOT_MAX_HOURS = 24;
export const CHECKOUT_MAX_HOURS = 24;

export type Finding = { kind: 'old-run-lease' | 'old-human-lease' | 'old-checkout-lease' | 'dead-run-lease' | 'old-pool-slot' | 'booted-without-lease' | 'probe-failed' | 'unavailable-simulator' | 'stale-runtime-volume' | 'stale-skill'; resource?: string; message: string; detail?: unknown };
export type Report = { swept: Lease[]; fixed: Lease[]; findings: Finding[]; freed_slots?: Slot[]; deleted?: { kind: string; id: string }[] };

export function doctor(db: DatabaseSync, inv: Inventory, deps: Deps, fix: boolean): Report {
  // Before the lock: both ask ps.
  const held = slots(db, deps.processStart);
  const asked = withStarts(db, deps);
  const report = tx(db, (): Report => {
    const swept = sweep(db, asked);
    const now = Date.parse(deps.now());
    const findings: Finding[] = [];
    const hours = (since: string) => Math.floor((now - Date.parse(since)) / 3_600_000);
    const leases = () => db.prepare('SELECT * FROM leases ORDER BY resource').all() as Lease[];
    const old = (l: Lease) => l.owner_type === 'run' && hours(l.taken_at) >= RUN_MAX_HOURS;
    // Before the findings: an old port takes younger leases along, and a lease that is gone is nothing to report.
    const fixed = fix ? drop(db, leases().filter(old)) : [];
    markIdle(db, fixed.map((l) => l.resource), deps.now());
    for (const l of leases()) {
      const h = hours(l.taken_at);
      if (old(l)) {
        findings.push({ kind: 'old-run-lease', resource: l.resource, message: `${l.resource} is held by run ${l.owner_id} for ${h} h; its give --run never came`, detail: l });
      } else if (abandoned(db, l.resource, asked)) {
        // Never removed by --fix: the command of the dead run may still use the device.
        findings.push({ kind: 'dead-run-lease', resource: l.resource, message: `the dibs run or take --boot that took ${l.resource} for ${l.owner_type} ${l.owner_id} is gone; its command may still run: check that nothing uses it, then dibs give --force ${l.resource}`, detail: l });
      } else if (l.owner_type === 'checkout' && h >= CHECKOUT_MAX_HOURS) {
        // Never removed by --fix: an agent may work in one checkout for days.
        findings.push({ kind: 'old-checkout-lease', resource: l.resource, message: `${l.resource} is held by checkout ${l.owner_id} for ${h} h; if nothing uses it, dibs give --force ${l.resource}`, detail: l });
      } else if (l.owner_type === 'human' && h >= HUMAN_MAX_HOURS) {
        // Never removed by --fix: a person's lease may be a long manual session.
        findings.push({ kind: 'old-human-lease', resource: l.resource, message: `${l.resource} is held by a human for ${h} h; give it back with dibs give`, detail: l });
      }
    }
    const freed: Slot[] = [];
    for (const s of held) {
      const h = hours(s.started_at);
      if (h < SLOT_MAX_HOURS) continue;
      const known = db.prepare('SELECT 1 FROM slot_starts WHERE pool = ? AND pid = ?').get(s.pool, s.pid);
      if (!known && fix) {
        db.prepare('DELETE FROM pool_slots WHERE pool = ? AND pid = ? AND started_at = ?').run(s.pool, s.pid, s.started_at);
        freed.push(s);
      } else {
        const next = known ? 'it is free when that process ends' : 'dibs cannot tell whether that process is still its command: if it is not, doctor --fix frees the slot';
        findings.push({ kind: 'old-pool-slot', message: `a slot of pool ${s.pool} is held by process ${s.pid} for ${h} h; ${next}`, detail: s });
      }
    }
    return { swept, fixed, findings, ...(freed.length && { freed_slots: freed }) };
  });
  const sims = inv.devices.filter((d) => simKey(d));
  const platforms = new Set<Platform>(sims.map((d) => d.platform));
  if (platforms.size === 0) return report;
  // Leased, or booted by dibs and idle, which `reap` shuts down. Read on both sides of the probe, which holds no lock: a device
  // taken or shut down in between is not one that runs without a lease.
  const accounted = () => {
    const byDibs = new Set(bootRows(db).map((r) => r.key));
    return new Set(sims.filter((d) => byDibs.has(simKey(d)!) || !unleased(db, d)));
  };
  try {
    const before = accounted();
    const booted = deps.booted(platforms, probeDeadline());
    const after = accounted();
    for (const d of sims) {
      if (!booted.has(simKey(d)!) || before.has(d) || after.has(d)) continue;
      const name = answerName(db, d, undefined); // as a take names it: the id can be the name of a lease of another device
      const namesake = deviceLease(db, d); // an adopt by others is busy while this lease of another device has the name
      const when = namesake ? ` once ${namesake.owner_type} ${namesake.owner_id} has given back the lease of that name, which is for another device` : '';
      report.findings.push({ kind: 'booted-without-lease', resource: name, message: `${name} is booted without a lease; dibs adopt ${name} leases it${when}` });
    }
  } catch (e) {
    if (!(e instanceof MachineError) || e.code !== 'probe-failed') throw e;
    report.findings.push({ kind: 'probe-failed', message: e.message, detail: e.detail });
  }
  return report;
}
