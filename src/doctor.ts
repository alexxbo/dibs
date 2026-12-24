import type { DatabaseSync } from 'node:sqlite';
import type { Inventory } from './inventory.ts';
import { MachineError } from './errors.ts';
import { probeDeadline, simKey, type Platform } from './devices.ts';
import { deviceKeys } from './catalog.ts';
import { bootRows, markIdle } from './lifecycle.ts';
import { sweep, tx, type Deps, type Lease } from './registry.ts';

// A run lease should end with its run's `give --run`; a human lease with the human's give. Neither has a timeout,
// so doctor only points at the old ones.
export const RUN_MAX_HOURS = 24;
export const HUMAN_MAX_HOURS = 24;

export type Finding = { kind: 'old-run-lease' | 'old-human-lease' | 'booted-without-lease' | 'probe-failed' | 'unavailable-simulator' | 'stale-runtime-volume'; resource?: string; message: string; detail?: unknown };
export type Report = { swept: Lease[]; fixed: Lease[]; findings: Finding[]; deleted?: { kind: string; id: string }[] };

export function doctor(db: DatabaseSync, inv: Inventory, deps: Deps, fix: boolean): Report {
  return tx(db, () => {
    const swept = sweep(db, deps);
    const now = Date.parse(deps.now());
    const findings: Finding[] = [];
    const fixed: Lease[] = [];
    const hours = (l: Lease) => (now - Date.parse(l.taken_at)) / 3_600_000;
    const del = db.prepare('DELETE FROM leases WHERE resource = ?');
    for (const l of db.prepare('SELECT * FROM leases ORDER BY resource').all() as Lease[]) {
      const h = Math.floor(hours(l));
      if (l.owner_type === 'run' && h >= RUN_MAX_HOURS) {
        if (fix) {
          del.run(l.resource);
          fixed.push(l);
          markIdle(db, [l.resource], deps.now());
        } else findings.push({ kind: 'old-run-lease', resource: l.resource, message: `${l.resource} is held by run ${l.owner_id} for ${h} h; its give --run never came`, detail: l });
      } else if (l.owner_type === 'human' && h >= HUMAN_MAX_HOURS) {
        // Never removed by --fix: a person's lease may be a long manual session.
        findings.push({ kind: 'old-human-lease', resource: l.resource, message: `${l.resource} is held by a human for ${h} h; give it back with dibs give`, detail: l });
      }
    }
    const sims = inv.devices.filter((d) => simKey(d));
    const platforms = new Set<Platform>(sims.map((d) => d.platform));
    if (platforms.size) {
      try {
        const booted = deps.booted(platforms, probeDeadline());
        const leased = new Set((db.prepare('SELECT resource FROM leases').all() as { resource: string }[]).map((r) => r.resource));
        const ours = new Set(bootRows(db).map((r) => r.key)); // booted by dibs and idle: `reap` shuts it down
        for (const d of sims) {
          if (booted.has(simKey(d)!) && !ours.has(simKey(d)!) && !deviceKeys(d).some((k) => leased.has(k))) {
            findings.push({ kind: 'booted-without-lease', resource: d.id, message: `${d.id} is booted without a lease; dibs adopt ${d.id} leases it` });
          }
        }
      } catch (e) {
        if (!(e instanceof MachineError) || e.code !== 'probe-failed') throw e;
        findings.push({ kind: 'probe-failed', message: e.message, detail: e.detail });
      }
    }
    return { swept, fixed, findings };
  });
}
