import type { DatabaseSync } from 'node:sqlite';
import { spawn, type ChildProcess } from 'node:child_process';
import { statfsSync } from 'node:fs';
import { constants } from 'node:os';
import { setTimeout as sleep } from 'node:timers/promises';
import type { Inventory } from './inventory.ts';
import { tx, type Owner } from './registry.ts';
import { MachineError } from './errors.ts';
import { SIGNALS } from './interrupt.ts';

// Pools this process tree already holds. A nested `dibs run` of the same pool runs at once,
// otherwise a pool of 1 waits for itself forever (idea from mokevnin/heavy).
// shortcut: every descendant inherits it, so parallel nested runs in one tree (or a hand-set env) skip the pool; track holders per tree if a script ever fans out.
export const HELD_ENV = 'MACHINE_POOLS_HELD';

// How many `dibs run` this one is inside of. A nested run is in the outer run's process group but its command is not, so
// it must end its command before the outer run kills it: each level gets half the grace of the one around it.
export const DEPTH_ENV = 'DIBS_RUN_DEPTH';

// From SIGTERM to SIGKILL. Long enough for a command that cleans up on SIGTERM; `docker stop` waits as long.
const GRACE_MS = 10_000;

export type Slot = { pool: string; pid: number; owner_type: string; owner_id: string; command: string; started_at: string };

const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'EPERM';
  }
};

// shortcut: a holder is identified by pid only; pid reuse after a crash could keep a slot busy until that pid dies,
// or fail the INSERT (exit 1) if the reused pid is the new dibs process itself. Add a start-time check if it ever happens.
function pruneDead(db: DatabaseSync, isAlive: (pid: number) => boolean): void {
  const del = db.prepare('DELETE FROM pool_slots WHERE pool = ? AND pid = ?');
  for (const s of db.prepare('SELECT pool, pid FROM pool_slots').all() as { pool: string; pid: number }[]) {
    if (!isAlive(s.pid)) del.run(s.pool, s.pid);
  }
}

export function slots(db: DatabaseSync, isAlive = alive): Slot[] {
  return tx(db, () => {
    pruneDead(db, isAlive);
    return db.prepare('SELECT * FROM pool_slots ORDER BY pool, started_at').all() as Slot[];
  });
}

// One try: true if a slot was taken for pid.
export function tryAcquire(db: DatabaseSync, inv: Inventory, pool: string, owner: Owner, pid: number, command: string, isAlive = alive): boolean {
  const size = inv.pools[pool];
  if (!size) throw new MachineError('unknown-resource', `pool "${pool}" is not in the inventory`, { pool });
  return tx(db, () => {
    pruneDead(db, isAlive);
    const used = (db.prepare('SELECT count(*) AS n FROM pool_slots WHERE pool = ?').get(pool) as { n: number }).n;
    if (used >= size) return false;
    db.prepare('INSERT INTO pool_slots (pool, pid, owner_type, owner_id, command, started_at) VALUES (?, ?, ?, ?, ?, ?)').run(
      pool, pid, owner.type, owner.id, command, new Date().toISOString(),
    );
    return true;
  });
}

export function release(db: DatabaseSync, pool: string, pid: number): void {
  tx(db, () => db.prepare('DELETE FROM pool_slots WHERE pool = ? AND pid = ?').run(pool, pid));
}

// Kills the whole process group of a command that finished or was told to stop: a build tool or test runner leaves
// children (Metro, adb servers, emulator helpers) that would otherwise keep the leases' devices and ports busy.
// TERM first, KILL after a grace. Returns once the group is gone. A process that SIGKILL does not end, such as another
// user's, gets half the grace more, so a nested run still gives up before the run around it kills it.
export async function killGroup(pgid: number, graceMs: number): Promise<void> {
  // Only ESRCH says that nothing is left. macOS answers EPERM while the last process is still exiting, and until it has
  // ended it keeps its ports: 40 ms for one with 2 GB of memory (2026-12-24).
  const signal = (sig: NodeJS.Signals | 0): boolean => {
    try {
      process.kill(-pgid, sig);
      return true;
    } catch (e) {
      return (e as NodeJS.ErrnoException).code !== 'ESRCH';
    }
  };
  const goneWithin = async (ms: number): Promise<boolean> => {
    for (const end = Date.now() + ms; Date.now() < end; await sleep(50)) if (!signal(0)) return true;
    return false;
  };
  if (!signal('SIGTERM') || (await goneWithin(graceMs))) return;
  signal('SIGKILL');
  await goneWithin(graceMs / 2);
}

export type RunHooks = {
  // Runs once the pool slot is held, before the command; the variables it returns are added to the command's environment.
  setup?: () => Promise<Record<string, string>>;
  // Runs after the command and its process group are gone, whatever the command did.
  teardown?: () => Promise<void>;
};

// Waits for a slot within timeout (pools wait, leases do not), runs cmd in its own process group, kills that group when
// cmd ends, dibs gets SIGTERM or the slot cannot be moved to cmd, frees the slot, returns cmd's exit code. Without a pool
// there is no slot to wait for.
export async function runInPool(
  db: DatabaseSync, inv: Inventory, pool: string | null, owner: Owner, cmd: string[], timeoutSec: number, hooks: RunHooks = {},
): Promise<number> {
  if (cmd.length === 0) throw new Error('run needs a command after --');
  const held = (process.env[HELD_ENV] ?? '').split(',').filter(Boolean);
  const nested = pool === null || held.includes(pool);
  const depth = Number(process.env[DEPTH_ENV]) || 0;
  // The slot belongs to dibs while it waits, then to the child: if dibs is killed, the slot stays busy until the command really ends.
  let holder = process.pid;
  if (!nested) {
    const deadline = Date.now() + timeoutSec * 1000;
    const started = Date.now();
    // shortcut: waiters poll, no FIFO, so a waiter can starve under steady load; add a queue table if waits ever look unfair.
    while (!tryAcquire(db, inv, pool, owner, process.pid, cmd.join(' '))) {
      if (Date.now() >= deadline) {
        throw new MachineError('pool-timeout', `pool ${pool}: no free slot within ${timeoutSec}s`, { pool, holders: slots(db).filter((s) => s.pool === pool) });
      }
      await sleep(250);
    }
    const waited = Date.now() - started;
    if (waited > 1000) console.error(JSON.stringify({ pool, waited_ms: waited }));
  }
  let tornDown = false;
  const teardown = async () => {
    if (!tornDown) await hooks.teardown?.();
    tornDown = true;
  };
  // detached makes the child its own group leader, so the terminal's signals no longer reach it: pass them on to the group.
  // The first SIGTERM also starts the grace; a repeated one is passed on and does not extend it.
  let child: ChildProcess;
  let ending: Promise<void> | undefined;
  let failed: unknown;
  const forward = (sig: NodeJS.Signals) => {
    if (sig === 'SIGTERM' && !ending) {
      ending = killGroup(child.pid!, GRACE_MS / 2 ** depth);
      return;
    }
    try {
      process.kill(-child.pid!, sig);
    } catch {
      // the group is already gone
    }
  };
  try {
    const extra = (await hooks.setup?.()) ?? {};
    return await new Promise<number>((resolve, reject) => {
      // Hooked from before the command starts until its group is gone: a signal that found no handler would end dibs and
      // leave the command running. The registry write below can wait for its lock, and a signal is handled after it.
      for (const s of SIGNALS) process.on(s, forward);
      child = spawn(cmd[0]!, cmd.slice(1), {
        stdio: 'inherit',
        detached: true,
        env: { ...process.env, ...extra, [DEPTH_ENV]: String(depth + 1), ...(pool !== null && { [HELD_ENV]: nested ? held.join(',') : [...held, pool].join(',') }) },
      });
      if (!nested && child.pid) {
        try {
          tx(db, () => db.prepare('UPDATE pool_slots SET pid = ? WHERE pool = ? AND pid = ?').run(child.pid!, pool, holder));
          holder = child.pid;
        } catch (e) {
          failed = e; // rejecting here would give the leases back while the command still uses them
          forward('SIGTERM');
        }
      }
      child.on('error', reject);
      child.on('exit', (code, signal) => {
        forward('SIGTERM'); // also after an early SIGTERM: what the command started since then has not had one
        ending!.then(() => (failed ? reject(failed) : resolve(code ?? (signal ? 128 + constants.signals[signal] : 1))), reject);
      });
    });
  } finally {
    for (const s of SIGNALS) process.off(s, forward);
    try {
      await teardown();
    } finally {
      if (!nested) release(db, pool!, holder);
    }
  }
}

export type DiskState = { path: string; free_gb: number; dispatch_min_gb: number; run_min_gb: number; dispatch_ok: boolean; run_ok: boolean };

// Thresholds from the inventory: a scheduler should not dispatch below dispatch_min, a run stops below run_min.
export function disk(inv: Inventory, path: string): DiskState {
  const s = statfsSync(path);
  const free_gb = Math.round(((s.bavail * s.bsize) / 1e9) * 10) / 10;
  return { path, free_gb, ...inv.disk, dispatch_ok: free_gb >= inv.disk.dispatch_min_gb, run_ok: free_gb >= inv.disk.run_min_gb };
}
