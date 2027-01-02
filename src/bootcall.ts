// The steps of a take or a run that boots devices, apart from cli.ts so that the tests can drive them with a clock and tools of their own.
import type { DatabaseSync } from 'node:sqlite';
import { bootDevice, endEmulator, endableBySerial, type BootIo, type BootTarget, type EmulatorProcess } from './boot.ts';
import { probeDeadline, type Platform } from './devices.ts';
import { MachineError } from './errors.ts';
import type { Limits } from './inventory.ts';
import { pause, signalsSeen } from './interrupt.ts';
import { CHECK_DUE, RESTART_DUE, START_DUE, afterGive, bootRows, claimBoot, claimForShutdown, dropClaims, emulatorLog, endLeftRunning, noteBooted, reap, rowOf, shutdownRows, type BootRow } from './lifecycle.ts';
import { endCall, holds, leasedSince, leftToOther, openCall, passOnSince, recordedDevices, takeWaiting, tx, withStarts, type BootPlan, type Deps, type Lease } from './registry.ts';
import { noteRestored, restoresAs, startMode } from './saved.ts';

// SQLite does not serve the waiting calls in turn, so one can wait out its time while others come and go. For a step that
// changed nothing when it failed.
export function again<T>(step: () => T): T {
  try {
    return step();
  } catch (e) {
    if (!(e instanceof MachineError) || e.code !== 'registry-locked') throw e;
    return step();
  }
}

export type BootCall = { db: DatabaseSync; deps: Deps; io: () => BootIo; stop: AbortSignal; home: string; headless: boolean; saved: boolean; limits: () => Limits };
export const bootCall = (o: BootCall) => {
  const { db, deps, io } = o;
  // Shuts down what dibs booted and nobody has held for limits.idle_minutes. Run before a take, a give and a doctor, so
  // an idle device does not outlive its time because no daemon watches the clock. A platform whose probe cannot answer is left out; a strict
  // call reports that after the others are done.
  const reapIdle = (strict: boolean) => {
    const rows = bootRows(db);
    if (rows.length === 0) return [];
    const running = new Set<string>();
    const probed = new Set<Platform>();
    let failure: MachineError | undefined;
    for (const platform of new Set(rows.map((r) => r.platform))) {
      try {
        for (const key of deps.booted(new Set([platform]), probeDeadline())) running.add(key);
        probed.add(platform);
      } catch (e) {
        if (!(e instanceof MachineError) || e.code !== 'probe-failed') throw e;
        failure ??= e;
      }
    }
    let shut;
    try {
      shut = reap(db, o.limits(), running, probed, io(), deps.now(), deps);
    } catch (e) {
      // A reap before a take or a give is a courtesy, so a locked registry does not fail the call.
      if (strict || !(e instanceof MachineError) || e.code !== 'registry-locked') throw e;
      // It may have claimed a device and not written its end. This process lives on, so the claim is freed here.
      again(() => dropClaims(db, deps));
      return [];
    }
    if (strict && failure) throw failure;
    return shut;
  };
  // Ctrl-C also ends the probe a take is asking, and that error is thrown before the handler of the signal has run.
  const takeUntilStop = async (attempt: () => Lease[], waitSec: number, nowMs?: () => number): Promise<Lease[]> => {
    try {
      return await takeWaiting(attempt, waitSec, (ms) => pause(ms, o.stop), nowMs);
    } catch (e) {
      await signalsSeen();
      o.stop.throwIfAborted();
      throw e;
    }
  };
  // Before each attempt of a take: a device whose dibs was killed while shutting it down stays busy until a reap has ended it.
  const reapDue = () => {
    if (bootRows(db).some((r) => r.due === 1)) reapIdle(false);
  };
  // Boots what a take planned. A call that fails, or gets a signal before the end, shuts down what it started and gives back what it
  // leased, so a refused take leaves nothing behind. Two things stay: a device whose lease it had lost by then, and whatever another call
  // of this owner has answered with or still boots. The last such call to fail cleans up for all. `own`: every lease the take answered.
  // `ready` runs once all are up. `answer` records that the call has them: with --boot and for a run, in one transaction with the check
  // that all of them still stand. It gets the deps of withStarts.
  const bootPlanned = async <T>(plan: BootPlan, own: Lease[], answer: (deps: Deps) => T, ready?: () => Promise<void>): Promise<T> => {
    // The boot this call is in the middle of: `row` once it has claimed the start, `proc` once its emulator runs.
    let boot = null as { target: BootTarget; row: BootRow | null; proc?: EmulatorProcess } | null;
    const started: { row: BootRow; proc: EmulatorProcess }[] = [];
    const ranSims: BootRow[] = []; // simulators this call ran `simctl` on
    let failure: unknown;
    try {
      for (const t of plan.targets) {
        if (o.stop.aborted) break;
        const current: NonNullable<typeof boot> = (boot = { target: t, row: null });
        const planned = plan.rows.find((r) => r.key === t.key);
        const start = { mode: startMode(o.headless, io().aqua), restored: o.saved };
        current.row = t.resume ? null : t.restart ? await endLeftRunning(db, t, own, io(), deps.now, undefined, start) : claimBoot(db, t, own, planned, deps.now(), start);
        // Another call of this owner may have planned the boot again, on another console port.
        const booting = current.row ?? bootRows(db).find((r) => r.key === t.key);
        // Another call of this owner may have started it since the take, without the state.
        if (o.saved && !current.row && !(booting && restoresAs(db, booting, start.mode))) {
          throw new MachineError('busy', `busy: ${t.resource} is being started without its saved state by another call of its owner`, { resource: t.resource });
        }
        const { serial, port } = booting ?? t;
        if (t.platform === 'ios') ranSims.push(current.row ?? booting ?? { key: t.key, resource: t.resource, platform: t.platform, serial, port, booted_at: deps.now(), idle_since: null, due: 0 });
        await bootDevice({ ...t, serial, port, resume: !current.row }, io(), { headless: o.headless, timeoutSec: plan.limits.boot_timeout_sec, logPath: emulatorLog(o.home, t.key), saved: o.saved ? start.mode : undefined, started: (proc) => started.push({ row: current.row!, proc: (current.proc = proc) }) });
        if (o.saved && current.row) noteRestored(db, current.row);
        if (booting?.due === CHECK_DUE) noteBooted(db, booting);
        boot = null;
      }
      if (!o.stop.aborted) await ready?.();
    } catch (e) {
      failure = e;
    }
    await signalsSeen();
    if (o.stop.aborted) failure = o.stop.reason;
    if (!failure) {
      if (!plan.call) return answer(deps);
      // A give or a sweep can end a lease while its device, or a later one, boots, or while a run looks up what else its owner holds.
      try {
        const known = withStarts(db, deps);
        const done = tx(db, (): { lost: Lease } | { value: T } => {
          const lost = own.find((l) => !holds(db, [l.resource], [l]));
          return lost ? { lost } : { value: answer(known) };
        });
        if ('value' in done) return done.value;
        const { resource } = done.lost;
        failure = new MachineError('boot-failed', `${resource} is not yours any more: its lease ended before this call was done`, { resource });
      } catch (e) {
        failure = e; // a registry that stayed locked: what was booted must not stay up unanswered
      }
    }
    const call = plan.call!;
    let known = deps;
    const judged = <T>(step: () => T): T => {
      known = withStarts(db, deps);
      return tx(db, step);
    };
    const names = (r: { resource: string; key: string }) => [r.resource, r.key];
    // Also by the device: another take of the owner, by another id, can have given the record the name of its own lease.
    const mine = (r: BootRow) => own.filter((l) => holds(db, [l.resource], [l]) && (names(r).includes(l.resource) || recordedDevices(db, l.resource).includes(r.key)));
    // The boot itself, not only its device: whoever plans or restarts it again gives the row another booted_at.
    const same = (a: BootRow, b: BootRow | null | undefined) => a.key === b?.key && a.booted_at === b.booted_at;
    // Without a lease nothing is ours to end: whoever ended the lease has shut the device down or started its idle time, and a take that has
    // just swept it is about to lease the device. Only a boot cut short goes all the same, or the next take would wait for it. A device
    // the next holder has leased but not restarted still has our booted_at: only the lease tells.
    // Under a lease the last of the calls that boot ends what was booted for them, unless the owner uses the device under a lease by another
    // id. A device that an earlier call booted is not theirs, and an emulator a take restarts is only if they leased it: a retry leaves the
    // mark for the next one. One whose boot an earlier call never saw to finish is ended by the call that waited for it in vain. Its holder
    // may use it as it runs, so none of these ends it: a signal, a call beside a dibs run of the owner, and one during which another call of
    // the owner was answered with it.
    const ends = (r: BootRow): boolean => {
      const held = mine(r);
      if (!held.length) return same(r, boot?.row) && !leasedSince(db, r.resource, own);
      const open = held.map((l) => openCall(db, l, call, known)).find(Boolean);
      if (!open?.last || leftToOther(db, r.key, own, call, open.since, known)) return false;
      const waitedFor = r.key === boot?.target.key;
      if (r.due === RESTART_DUE) return open.goes && waitedFor;
      if (r.due !== 0 && r.due !== CHECK_DUE) return false;
      return r.booted_at >= open.since || (r.due === CHECK_DUE && open.alone && open.since !== 'never' && !o.stop.aborted && waitedFor);
    };
    // In one transaction, or a take that is still probing joins a boot that has just been given up. The devices this call has to end stay
    // leased and due until they are down: a take of the same owner is busy until then, and a dibs killed before that leaves them to reap.
    // A device that was already running gets its idle time in the transaction that frees its lease, or a dibs killed in between would leave
    // it for good. A device this call was to boot first gets none: the call may not have reached it, and a reap would end it under whoever
    // boots it by hand later.
    const firstBoots = plan.targets.filter((t) => !t.resume && !t.restart).map((t) => t.resource);
    const free = (leases: Lease[]) => {
      const given = endCall(db, leases, call, known);
      // A device this call was to boot and never started keeps no record: with its lease gone, reap would take it for one left running
      // and end what someone boots by hand.
      for (const r of bootRows(db)) {
        if (given.some((l) => l.resource === r.resource) && firstBoots.includes(r.resource) && plan.rows.some((p) => same(r, p))) db.prepare('DELETE FROM booted WHERE key = ?').run(r.key);
      }
      afterGive(db, given.filter((l) => !firstBoots.includes(l.resource)), true, deps.now());
    };
    // `endable`: whether adb can end the emulator this call was starting. Null when that is not known and decides whether it can stay.
    const release = (endable: boolean | null) => judged(() => {
      const rows = bootRows(db);
      const lost = !!boot && !holds(db, names(boot.target), own);
      const stays = !!boot?.proc && !lost && !rows.some((r) => same(r, boot?.row) && ends(r));
      if (stays && endable === null) return null;
      const ending = rows.filter((r) => ends(r) || (stays && !endable && same(r, boot?.row)));
      // A plain give early in a boot finds nothing to end and drops the record, while `bootstatus -b` or the emulator goes on booting.
      // With neither lease nor record nothing else would end it, so it is claimed for shutdown. Another owner can have leased it under a
      // name it got since.
      const leased = db.prepare('SELECT 1 FROM leases LEFT JOIN leased_devices USING (resource) WHERE resource IN (?, ?) OR key = ?');
      const orphans = [...ranSims, ...started.filter((s) => !s.proc.exited()).map((s) => s.row)]
        .filter((r) => !rows.some((x) => x.key === r.key) && !leased.get(r.resource, r.key, r.key));
      for (const r of orphans) claimForShutdown(db, r, deps.now());
      for (const r of rows) {
        // A start this call planned and never made goes now and not with its lease, or the cap would count it as a boot in progress. Also when
        // this call has no lease on it any more: a take of the owner by another id of the device has moved the record to its lease.
        if (r.due === START_DUE ? plan.rows.some((p) => same(r, p)) : !mine(r).length && ending.includes(r)) db.prepare('DELETE FROM booted WHERE key = ?').run(r.key);
        else if (ending.includes(r)) db.prepare('UPDATE booted SET due = 1 WHERE key = ?').run(r.key);
      }
      for (const l of own) {
        const open = openCall(db, l, call, known);
        if (open?.last) passOnSince(db, l.resource, open.since);
      }
      const busy = own.filter((l) => ending.some((r) => mine(r).includes(l)));
      free(own.filter((l) => !busy.includes(l)));
      return { ending: [...ending, ...orphans], busy, orphans, lost };
    });
    let endable: boolean | null = null;
    const { ending, busy, orphans, lost } = release(null) ?? release((endable = await endableBySerial(rowOf(boot!.row!), boot!.proc!, io())))!;
    // A failed boot ends with its process, whoever has leased the device by now. After a signal that holder may still wait for it.
    if (boot?.proc && !o.stop.aborted && lost && !ending.some((r) => same(r, boot?.row))) boot.proc.kill();
    // One that exited by itself after it was ready is left to adb: its process id may belong to another program by now.
    const procOf = (r: BootRow) => started.find((s) => same(r, s.row) && (s.proc === boot?.proc || !s.proc.exited()))?.proc;
    const emulators = ending.filter((r) => r.platform === 'android').map((row) => ({ row, proc: procOf(row) }));
    // Side by side: whoever signalled this call may send SIGKILL 15 s later.
    await Promise.all(emulators.map(({ row, proc }) => endEmulator(rowOf(row), proc, io(), !same(row, boot?.row) || endable !== false)));
    // An orphan's claim is a lease of its own, which shutdownRows below gives up with the record.
    const ended = emulators.filter((e) => e.proc && !orphans.some((o) => o.key === e.row.key)).map((e) => e.row);
    // A shutdown that fails keeps its row (due), so reap ends the device later. endEmulator has waited for these emulators.
    const others = ending.filter((r) => !ended.includes(r));
    if (others.length) shutdownRows(db, others, io(), deps.now(), 0);
    judged(() => {
      for (const r of ended) db.prepare('DELETE FROM booted WHERE key = ? AND booted_at = ? AND due = 1').run(r.key, r.booted_at);
      free(busy);
    });
    throw failure;
  };
  return { bootPlanned, reapIdle, reapDue, takeUntilStop };
};
