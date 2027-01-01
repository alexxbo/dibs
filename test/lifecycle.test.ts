// Intent: a cap on booted simulators and emulators and a memory budget from hw.memsize with a per-device
// cost the user can set; devices dibs booted are accounted for in the registry, shut down only when idle and unheld.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { bootDevice, endEmulator, freeConsolePort, type BootIo, type BootTarget, type EmulatorProcess } from '../src/boot.ts';
import { doctor } from '../src/doctor.ts';
import { DEFAULT_LIMITS, validateInventory } from '../src/inventory.ts';
import { RESTART_DUE, afterGive, bootRows, capWarnings, checkCapacity, CHECK_DUE, claimBoot, endLeftRunning, memoryBudgetGb, noteBooted, reap, shutdownRows } from '../src/lifecycle.ts';
import { adopt, devices, give, list, MachineError, openRegistry, prune, sweep, take, type BootPlan, type Deps, type Owner } from '../src/registry.ts';
import { alive, code, inv, scratch, setup } from './helpers.ts';
import { PRO_MAX, SE } from './machine.ts';

const GIB = 2 ** 30;
const mac36 = 36 * GIB; // the memory of the Mac the defaults were measured on

test('the default memory budget is half of hw.memsize unless the user sets one', () => {
  assert.equal(memoryBudgetGb(DEFAULT_LIMITS, mac36), 18);
  assert.equal(memoryBudgetGb({ ...DEFAULT_LIMITS, memory_budget_gb: 7 }, mac36), 7);
});

test('capacity: the fifth device passes the default cap of four, whatever platform it is', () => {
  const l = DEFAULT_LIMITS;
  checkCapacity(l, { ios: 2, android: 1 }, { ios: 1, android: 0 }, 128 * GIB); // four: allowed
  assert.throws(() => checkCapacity(l, { ios: 2, android: 2 }, { ios: 0, android: 1 }, 128 * GIB), (e: MachineError) => e.code === 'capacity' && /5 .*cap is 4/.test(e.message));
});

test('capacity: devices count at their own cost against the budget (3 GB iOS and 4 GB Android by default)', () => {
  const l = { ...DEFAULT_LIMITS, max_booted: 10 };
  // 18 GB budget on 36 GiB: 4 Android (16) fit, plus one iOS (19) does not.
  checkCapacity(l, { ios: 0, android: 3 }, { ios: 0, android: 1 }, mac36);
  assert.throws(() => checkCapacity(l, { ios: 0, android: 4 }, { ios: 1, android: 0 }, mac36), (e: MachineError) => e.code === 'capacity' && /19 GB.*18 GB/.test(e.message));
  const cheap = { ...l, cost_gb: { ios: 1, android: 1 } };
  checkCapacity(cheap, { ios: 0, android: 4 }, { ios: 1, android: 0 }, mac36);
});

test('console ports: even, from 5554, skipping a listener on the console or the adb port and ports of emulators being started', () => {
  assert.equal(freeConsolePort(new Set(), new Set()), 5554);
  assert.equal(freeConsolePort(new Set([5555]), new Set()), 5556);
  assert.equal(freeConsolePort(new Set([5554]), new Set([5556, 5557])), 5558);
  const all = new Set<number>();
  for (let p = 5554; p <= 5683; p++) all.add(p);
  assert.equal(freeConsolePort(all, new Set()), null);
  assert.equal(freeConsolePort(new Set([5682]), new Set()), 5554);
  const last = new Set<number>();
  for (let p = 5554; p < 5682; p++) last.add(p);
  assert.equal(freeConsolePort(last, new Set()), 5682);
});

test('limits in inventory.yaml: defaults, user values, and a value that is not a sensible number is an error', () => {
  assert.deepEqual(validateInventory({}).limits, DEFAULT_LIMITS);
  const set = validateInventory({ limits: { max_booted: 2, memory_budget_gb: 9.5, cost_gb: { android: 6 }, idle_minutes: 0, boot_timeout_sec: 120 } }).limits;
  assert.deepEqual(set, { max_booted: 2, memory_budget_gb: 9.5, cost_gb: { ios: 3, android: 6 }, idle_minutes: 0, boot_timeout_sec: 120 });
  for (const bad of [{ max_booted: 0 }, { max_booted: 1.5 }, { memory_budget_gb: -1 }, { cost_gb: { ios: 'big' } }, { idle_minutes: -5 }, { boot_timeout_sec: 1 }]) {
    assert.throws(() => validateInventory({ limits: bad }), /limits\./, JSON.stringify(bad));
  }
});

const plan = (over: Partial<BootPlan> = {}): BootPlan => ({ limits: DEFAULT_LIMITS, boot: true, totalBytes: mac36, targets: [], created: [], rows: [], ...over });

// A take --boot whose devices have booted, up to its answer.
const takeAndStart = (db: DatabaseSync, owner: Owner, wanted: string[], deps: Deps, catalog = inv) => {
  const p = plan();
  const own = take(db, catalog, owner, wanted, null, deps, p);
  for (const t of p.targets) {
    const row = claimBoot(db, t, own, undefined, deps.now());
    if (row) noteBooted(db, row);
  }
};

test('take with a boot plan records a row and a console port for each shut-down device, and plans no boot for a running one', () => {
  const { db, deps } = setup();
  const p = plan();
  take(db, inv, { type: 'run', id: 'a' }, ['iphone-16', 'pixel-emu', 'pixel-emu-2'], null, { ...deps, booted: () => new Set(['pixel_avd_2']), toolBooted: () => new Set(['pixel-emu-2']) }, p);
  assert.deepEqual(p.targets, [
    { resource: 'iphone-16', platform: 'ios', key: 'B7E4D21A-3C58-4F09-9D6E-1A2F8C40B7D3', serial: null, port: null },
    { resource: 'pixel-emu', platform: 'android', key: 'pixel_avd', serial: 'emulator-5554', port: 5554 },
  ]);
  assert.deepEqual(bootRows(db).map((r) => [r.key, r.resource, r.idle_since]), [['B7E4D21A-3C58-4F09-9D6E-1A2F8C40B7D3', 'iphone-16', null], ['pixel_avd', 'pixel-emu', null]]);
});

test('two concurrent takes never get the same console port: the second sees the first one\'s row', () => {
  const { db, deps } = setup();
  const a = plan();
  const b = plan();
  take(db, inv, { type: 'run', id: 'a' }, ['pixel-emu'], null, deps, a);
  take(db, inv, { type: 'run', id: 'b' }, ['pixel-emu-2'], null, deps, b);
  assert.deepEqual([a.targets[0]!.port, b.targets[0]!.port], [5554, 5556]);
});

test('a take that would pass the cap writes nothing: no lease and no row', () => {
  const { db, deps } = setup();
  const p = plan({ limits: { ...DEFAULT_LIMITS, max_booted: 1 } });
  assert.equal(code(() => take(db, inv, { type: 'run', id: 'a' }, ['iphone-16', 'pixel-emu'], null, deps, p)), 'capacity');
  assert.deepEqual(db.prepare('SELECT * FROM leases').all(), []);
  assert.deepEqual(bootRows(db), []);
});

test('a Mac without adb counts no emulators and can still boot an iOS simulator', () => {
  const { db, deps } = setup({
    booted: (platforms) => {
      if (platforms.has('android')) throw new MachineError('probe-failed', 'adb probe missing', { tool: 'adb', kind: 'missing' });
      return new Set();
    },
  });
  const p = plan();
  take(db, inv, { type: 'run', id: 'a' }, ['iphone-16'], null, deps, p);
  assert.equal(p.targets.length, 1);
});

// Source: a take --boot of a simulator exited 8 for a broken adb, which it asked only to count the running devices for the cap.
for (const [broken, booted, wanted, warning] of [
  ['android', 'pixel-emu', 'iphone-16', 'the cap counts only the emulators that dibs booted, not others that may run: the probe hung'],
  ['ios', 'iphone-16', 'pixel-emu', 'the cap counts only the simulators that dibs booted, not others that may run: the probe hung'],
] as const) {
  test(`when the ${broken} devices cannot be counted, a boot of the other platform counts those that dibs booted, and says so`, () => {
    const { db, deps } = setup();
    takeAndStart(db, { type: 'run', id: 'a' }, [booted], deps);
    const hangs: Deps = {
      ...deps,
      now: () => '2026-11-16T01:00:00Z', // past the time in which any boot on record counts
      booted: (platforms) => {
        if (platforms.has(broken)) throw new MachineError('probe-failed', 'the probe hung', { tool: 'x', kind: 'timeout' });
        return new Set();
      },
    };
    const boot = (max_booted: number) => {
      const p = plan({ limits: { ...DEFAULT_LIMITS, max_booted } });
      take(db, inv, { type: 'run', id: 'b' }, [wanted], null, hangs, p);
      return p;
    };
    assert.throws(() => boot(1), (e: MachineError) => e.code === 'capacity' && e.message === `booting would run 2 simulators and emulators; the cap is 1; ${warning}`);
    const p = boot(2);
    assert.deepEqual(p.targets.map((t) => t.resource), [wanted]);
    assert.deepEqual(capWarnings(p.uncounted), [warning]);
  });
}

test('a lease whose owner died leaves its booted device running and idle from the sweep', () => {
  const { db, deps } = setup();
  takeAndStart(db, { type: 'checkout', id: '/gone' }, ['iphone-16'], deps);
  sweep(db, { pathExists: () => false, processStart: () => null, now: () => '2026-11-16T01:00:00Z' });
  assert.equal(bootRows(db)[0]!.idle_since, '2026-11-16T01:00:00Z');
});

const io = (log: string[], fail = false): BootIo => ({
  tool: (_t, cmd, args) => {
    log.push([cmd, ...args].join(' '));
    if (fail) throw new MachineError('probe-failed', 'simctl probe failed', { tool: 'simctl', kind: 'failed' });
    return '';
  },
  slowTool: async () => '',
  startEmulator: () => ({ exited: () => false, kill: () => {} }),
  sleep: async () => {},
  nap: (ms) => delay(ms),
  block: (ms) => void Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms),
  stop: new AbortController().signal,
  now: Date.now,
  aqua: true,
  emulatorBin: 'emulator',
});
const idleFor = (db: DatabaseSync, minutes: number, now: string) =>
  db.prepare('UPDATE booted SET idle_since = ?').run(new Date(Date.parse(now) - minutes * 60_000).toISOString());

test('reap: a shutdown that fails keeps the row and the next reap tries again at once, even with idle_minutes 0', () => {
  const { db, deps } = setup();
  takeAndStart(db, { type: 'run', id: 'a' }, ['iphone-16'], deps);
  const now = '2026-11-16T02:00:00Z';
  db.exec('DELETE FROM leases'); // given back with --keep-booted
  idleFor(db, 45, now);
  const log: string[] = [];
  const failed = reap(db, DEFAULT_LIMITS, new Set(['B7E4D21A-3C58-4F09-9D6E-1A2F8C40B7D3']), new Set(['ios']), io(log, true), now, alive);
  assert.equal(failed[0]!.ok, false);
  assert.equal(bootRows(db)[0]!.idle_since, now);
  const again = reap(db, { ...DEFAULT_LIMITS, idle_minutes: 0 }, new Set(['B7E4D21A-3C58-4F09-9D6E-1A2F8C40B7D3']), new Set(['ios']), io(log), '2026-11-16T02:00:05Z', alive);
  assert.deepEqual(again, [{ resource: 'iphone-16', ok: true }]);
  assert.deepEqual(log.filter((l) => l.includes('shutdown')), ['xcrun simctl shutdown B7E4D21A-3C58-4F09-9D6E-1A2F8C40B7D3', 'xcrun simctl shutdown B7E4D21A-3C58-4F09-9D6E-1A2F8C40B7D3']);
  assert.deepEqual(bootRows(db), []);
});

test('reap drops the row of a device someone shut down, but not while its boot may still be in progress', () => {
  const { db, deps } = setup();
  takeAndStart(db, { type: 'run', id: 'a' }, ['pixel-emu'], deps);
  const log: string[] = [];
  // Held by a, so only the "no longer running" rule applies; the lease check keeps leased rows out of every reap.
  db.exec('DELETE FROM leases');
  assert.deepEqual(reap(db, DEFAULT_LIMITS, new Set(), new Set(['android']), io(log), '2026-11-16T00:05:00Z', alive), []);
  assert.equal(bootRows(db).length, 1); // booted 5 minutes ago: it may still be starting
  assert.deepEqual(reap(db, DEFAULT_LIMITS, new Set(), new Set(['android']), io(log), '2026-11-16T00:11:00Z', alive), []);
  assert.equal(bootRows(db).length, 0);
  assert.deepEqual(log, []); // nothing was shut down: there was nothing running
});

// Source: the same bug as the missed `adb devices` answer in lifecycle-cli; a console port tells a missed emulator from an ended one.
for (const [what, listed, ports, kept] of [
  ['whose adb port is still listened on', [], [5555], true],
  ['whose ports another emulator has taken since', [['other_avd', 'emulator-5554']], [5554, 5555], false],
] as const) {
  test(`reap ${kept ? 'keeps' : 'drops'} the record of an emulator ${what} and that adb does not list`, () => {
    const { db, deps } = setup();
    takeAndStart(db, { type: 'run', id: 'a' }, ['pixel-emu'], deps);
    db.exec('DELETE FROM leases');
    idleFor(db, 45, '2026-11-16T00:11:00Z');
    const log: string[] = [];
    reap(db, DEFAULT_LIMITS, new Set(), new Set(['android']), io(log), '2026-11-16T00:11:00Z', { ...alive, listening: () => new Set(ports), emulators: () => new Map(listed) });
    assert.equal(bootRows(db).length, kept ? 1 : 0);
    assert.deepEqual(log, []); // adb cannot kill by serial what it does not list: nothing is claimed
  });
}

// Source: reap asks adb and lsof about a missed emulator before it takes the registry lock, so another call can use the device meanwhile.
for (const [what, change] of [
  ['leased', "INSERT INTO leases (resource, owner_type, owner_id, note, taken_at) VALUES ('pixel-emu', 'run', 'b', NULL, '2026-11-16T00:11:00Z')"],
  ['booted again', "UPDATE booted SET booted_at = '2026-11-16T00:10:59Z'"],
] as const) {
  test(`reap keeps the record of an emulator that another call has ${what} while reap asked whether it still runs`, () => {
    const { db, deps, home } = setup();
    takeAndStart(db, { type: 'run', id: 'a' }, ['pixel-emu'], deps);
    db.exec('DELETE FROM leases');
    let asked = 0;
    const listening = () => {
      asked++;
      const other = new DatabaseSync(join(home, 'leases.db'), { timeout: 0 });
      other.exec(change);
      other.close();
      return new Set<number>(); // the emulator of that record has ended
    };
    reap(db, DEFAULT_LIMITS, new Set(), new Set(['android']), io([]), '2026-11-16T00:11:00Z', { ...alive, listening });
    assert.equal(asked, 1);
    assert.deepEqual(bootRows(db).map((r) => r.resource), ['pixel-emu']);
  });
}

// Source: a take deleted the record of an emulator its holder still had leased.
test('a take never drops the record of a leased device, even one that is not running', () => {
  const { db, deps } = setup();
  takeAndStart(db, { type: 'run', id: 'a' }, ['pixel-emu'], deps);
  take(db, inv, { type: 'run', id: 'b' }, ['pixel-emu-2'], null, { ...deps, now: () => '2026-11-16T00:11:00Z' });
  assert.deepEqual(bootRows(db).map((r) => r.resource), ['pixel-emu']);
});

// Source: a record with neither a lease nor an idle time, left by a give that was killed half way, was never shut down.
test('reap starts the idle time of a running device whose record has neither a lease nor an idle time, and ends it after that', () => {
  const { db, deps } = setup();
  takeAndStart(db, { type: 'run', id: 'a' }, ['iphone-16'], deps);
  db.exec('DELETE FROM leases');
  const log: string[] = [];
  const reapAt = (time: string) => reap(db, DEFAULT_LIMITS, new Set(['B7E4D21A-3C58-4F09-9D6E-1A2F8C40B7D3']), new Set(['ios']), io(log), time, alive);
  assert.deepEqual(reapAt('2026-11-16T02:00:00Z'), []);
  assert.equal(bootRows(db)[0]!.idle_since, '2026-11-16T02:00:00Z');
  assert.deepEqual(reapAt('2026-11-16T02:31:00Z'), [{ resource: 'iphone-16', ok: true }]);
});

// Source: README, a lease of a dead process is dropped; the lease dibs holds while it shuts a device down is one.
test('a device whose dibs was killed while shutting it down is ended by the next reap, whatever idle_minutes is', () => {
  const { db, deps } = setup();
  const a = { type: 'run', id: 'a' } as const;
  takeAndStart(db, a, ['iphone-16'], deps);
  afterGive(db, give(db, a, [], false), false, deps.now()); // and no shutdown follows
  const log: string[] = [];
  const again = (processStart: () => string | null) => reap(db, { ...DEFAULT_LIMITS, idle_minutes: 0 }, new Set(['B7E4D21A-3C58-4F09-9D6E-1A2F8C40B7D3']), new Set(['ios']), io(log), '2026-11-16T00:01:00Z', { ...alive, processStart });
  assert.deepEqual(again(() => { throw new Error('ps is blocked'); }), []); // not known to be dead: left to it
  assert.deepEqual(again(() => null), [{ resource: 'iphone-16', ok: true }]);
  assert.deepEqual(log, ['xcrun simctl shutdown B7E4D21A-3C58-4F09-9D6E-1A2F8C40B7D3']);
  assert.deepEqual([db.prepare('SELECT * FROM leases').all(), bootRows(db)], [[], []]);
});

// Source: a take --wait reaped just before the giving dibs was killed and planned just after: it waited for a boot nobody had started.
test('a take leaves the lease of a dibs that was killed while shutting a device down to the reap that ends the device', () => {
  const { db, deps } = setup();
  const a = { type: 'run', id: 'a' } as const;
  const b = { type: 'run', id: 'b' } as const;
  takeAndStart(db, a, ['pixel-emu'], deps);
  afterGive(db, give(db, a, [], false), false, deps.now());
  const dead = { ...deps, processStart: () => null };
  assert.equal(code(() => take(db, inv, b, ['pixel-emu'], null, dead, plan())), 'busy');
  reap(db, DEFAULT_LIMITS, new Set(), new Set(['android']), io([]), deps.now(), dead);
  const p = plan();
  take(db, inv, b, ['pixel-emu'], null, dead, p);
  assert.deepEqual(p.targets, [{ resource: 'pixel-emu', platform: 'android', key: 'pixel_avd', serial: 'emulator-5554', port: 5554 }]); // started, not resumed
});

// Source: review of the give that was killed half way. Each of these dropped the lease, and adopt then leased a device that was going down.
for (const [what, ask, answer] of [
  ['list shows', (db, deps) => list(db, deps).map((l) => l.resource), ['iphone-16']],
  ['devices shows', (db, deps) => devices(db, inv, deps).filter((d) => d.lease).map((d) => d.id), ['iphone-16']],
  ['prune keeps', (db, deps) => prune(db, deps), []],
  ['adopt is busy with', (db, deps) => code(() => adopt(db, inv, { type: 'run', id: 'b' }, 'iphone-16', deps)), 'busy'],
  ['doctor --fix keeps', (db, deps) => doctor(db, inv, deps, true).swept, []],
] as [string, (db: DatabaseSync, deps: Deps) => unknown, unknown][]) {
  test(`${what} the lease of a dibs that was killed while shutting a device down`, () => {
    const { db, deps } = setup();
    const a = { type: 'run', id: 'a' } as const;
    takeAndStart(db, a, ['iphone-16'], deps);
    afterGive(db, give(db, a, [], false), false, deps.now()); // and no shutdown follows
    assert.deepEqual(ask(db, { ...deps, booted: () => new Set(['UDID-1']), processStart: () => null }), answer);
    assert.deepEqual(db.prepare('SELECT resource, note FROM leases').all().map((l) => ({ ...l })), [{ resource: 'iphone-16', note: 'dibs is shutting it down' }]);
  });
}

// Source: review of that lease. Ten minutes after its boot, a reap freed an emulator that adb had stopped listing before its port was free.
test('reap keeps an emulator leased until its port is free when its dibs was killed while shutting it down and adb does not list it', () => {
  const { db, deps } = setup();
  const a = { type: 'run', id: 'a' } as const;
  takeAndStart(db, a, ['pixel-emu'], deps);
  afterGive(db, give(db, a, [], false), false, deps.now()); // and no shutdown follows
  const leased: unknown[] = []; // at each look at the ports
  const ending: BootIo = {
    ...io([]),
    tool: (t) => {
      if (t !== 'lsof') return '';
      leased.push(db.prepare('SELECT resource FROM leases').get()?.resource);
      return leased.length < 3 ? 'p812\nn127.0.0.1:5555\n' : '';
    },
  };
  const shut = reap(db, DEFAULT_LIMITS, new Set(), new Set(['android']), ending, '2026-11-16T00:11:00Z', { ...alive, processStart: () => null, listening: () => new Set([5555]) });
  assert.deepEqual(shut, [{ resource: 'pixel-emu', ok: true }]);
  assert.deepEqual(leased, ['pixel-emu', 'pixel-emu', 'pixel-emu']);
  assert.deepEqual([db.prepare('SELECT * FROM leases').all(), bootRows(db)], [[], []]);
});

// Source: review of a give killed while its kill was on the way. The emulator was still listed for the reap but no longer told its name;
// the next take waited boot_timeout_sec for a boot nobody had started.
test('an emulator that ended after its shutdown counted as failed is no boot in progress: it leaves the cap alone and a take starts it again', () => {
  const { db, deps } = setup();
  const a = { type: 'run', id: 'a' } as const;
  takeAndStart(db, a, ['pixel-emu'], deps);
  afterGive(db, give(db, a, [], false), false, deps.now());
  const ending: BootIo = { ...io([]), tool: (_t, _cmd, args) => (args[0] === 'devices' ? 'List of devices attached\nemulator-5554\tdevice\n' : '') };
  assert.equal(reap(db, DEFAULT_LIMITS, new Set(['pixel_avd']), new Set(['android']), ending, deps.now(), { ...deps, processStart: () => null })[0]!.ok, false);
  const other = plan({ limits: { ...DEFAULT_LIMITS, max_booted: 1 } });
  take(db, inv, { type: 'run', id: 'b' }, ['pixel-emu-2'], null, deps, other);
  assert.equal(other.targets.length, 1);
  const again = plan();
  take(db, inv, { type: 'run', id: 'c' }, ['pixel-emu'], null, deps, again);
  assert.deepEqual(again.targets.map((t) => [t.resource, t.resume, t.restart]), [['pixel-emu', undefined, undefined]]);
});

// Source: a real emulator held to background priority ended 11 s after its kill, and the next take --boot had failed by then. README: a
// shutdown that failed is retried by the next reap. Review of that wait: its error said that the emulator still ran, whatever dibs had seen.
const lsofFails = () => { throw new MachineError('probe-failed', 'lsof probe timeout: lsof did not answer in 10s', { tool: 'lsof', kind: 'timeout' }); };
for (const [what, listedSec, lsof, error] of [
  ['that ends 11 s after its kill is waited for', 11, () => '', null],
  ['that adb lists for more than a minute after its kill is a failed shutdown', 100, () => '', 'emulator-5554 was not seen to end: adb still lists it'],
  ['whose adb port stays in use is a failed shutdown', 0, () => 'p812\nn127.0.0.1:5555\n', 'emulator-5554 was not seen to end: port 5555 is still in use'],
  ['whose ports dibs cannot read is a failed shutdown', 0, lsofFails, 'emulator-5554 was not seen to end: lsof probe timeout: lsof did not answer in 10s'],
] as const) {
  test(`an emulator ${what}${error ? ': its lease goes back and its record stays due' : ''}`, () => {
    const { db, deps } = setup();
    const a = { type: 'run', id: 'a' } as const;
    takeAndStart(db, a, ['pixel-emu'], deps);
    let clock = 0;
    const slow: BootIo = {
      ...io([]), now: () => (clock += 10_000),
      tool: (t, _cmd, args) => (t === 'lsof' ? lsof() : args.includes('emu') ? 'pixel_avd\nOK' : clock < 10_000 + listedSec * 1000 ? 'emulator-5554\tdevice\n' : ''),
    };
    const shut = shutdownRows(db, afterGive(db, give(db, a, [], false), false, deps.now()), slow, deps.now());
    assert.deepEqual(shut, [{ resource: 'pixel-emu', ...(error ? { ok: false, error } : { ok: true }) }]);
    assert.deepEqual([db.prepare('SELECT * FROM leases').all(), bootRows(db).map((r) => r.due)], [[], error ? [1] : []]);
  });
}

// Source: review of the lease dibs holds while it shuts a device down; `give --force` drops it, and the device can have a new holder
// before the first shutdown answers.
test('a shutdown whose claim was forced away leaves the next holder its lease and its boot record, whether it succeeds or fails', () => {
  for (const fails of [false, true]) {
    const { db, deps } = setup();
    const a = { type: 'run', id: 'a' } as const;
    takeAndStart(db, a, ['iphone-16'], deps);
    const claimed = afterGive(db, give(db, a, [], false), false, deps.now());
    shutdownRows(db, afterGive(db, give(db, null, ['iphone-16'], true), false, deps.now()), io([]), deps.now());
    takeAndStart(db, { type: 'run', id: 'b' }, ['iphone-16'], { ...deps, now: () => '2026-11-16T00:01:01Z' });
    shutdownRows(db, claimed, io([], fails), '2026-11-16T00:01:02Z');
    assert.deepEqual(bootRows(db).map((r) => [r.resource, r.booted_at, r.due]), [['iphone-16', '2026-11-16T00:01:01Z', 0]]);
    assert.deepEqual(db.prepare('SELECT owner_id FROM leases').all().map((l) => l.owner_id), ['b']);
  }
});

test('reap leaves rows of a platform it did not probe alone', () => {
  const { db, deps } = setup();
  takeAndStart(db, { type: 'run', id: 'a' }, ['pixel-emu'], deps);
  db.exec('DELETE FROM leases');
  reap(db, DEFAULT_LIMITS, new Set(), new Set(['ios']), io([]), '2026-11-17T00:00:00Z', alive);
  assert.equal(bootRows(db).length, 1);
});

// Source: a registry of schema 3 holds live leases (migration.test.ts covers v1 and v2).
test('a v3 registry opens as v4 with its leases and a booted table', () => {
  const home = scratch();
  const raw = new DatabaseSync(join(home, 'leases.db'));
  raw.exec(`CREATE TABLE leases (resource TEXT PRIMARY KEY, owner_type TEXT NOT NULL CHECK (owner_type IN ('process','checkout','run','human')), owner_id TEXT NOT NULL, note TEXT, taken_at TEXT NOT NULL, base_port INTEGER);
    CREATE TABLE pool_slots (pool TEXT NOT NULL, pid INTEGER NOT NULL, owner_type TEXT NOT NULL, owner_id TEXT NOT NULL, command TEXT NOT NULL, started_at TEXT NOT NULL, PRIMARY KEY (pool, pid));
    INSERT INTO leases VALUES ('7DFC7024-088F-46B6-80D2-15216D206FA6', 'run', '4711', NULL, '2026-12-20T10:00:00Z', NULL);
    PRAGMA user_version = 3;`);
  raw.close();
  const db = openRegistry(home);
  assert.deepEqual(db.prepare('SELECT resource, owner_id FROM leases').all().map((r) => ({ ...r })), [{ resource: '7DFC7024-088F-46B6-80D2-15216D206FA6', owner_id: '4711' }]);
  assert.deepEqual(bootRows(db), []);
  assert.equal((db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version, 4);
});

test('the cap counts a boot still in progress: its row is not yet reported by adb, and a second take a moment later is refused', () => {
  const { db, deps } = setup();
  const limits = { ...DEFAULT_LIMITS, max_booted: 1 };
  take(db, inv, { type: 'run', id: 'a' }, ['pixel-emu'], null, deps, plan({ limits }));
  assert.equal(code(() => take(db, inv, { type: 'run', id: 'b' }, ['pixel-emu-2'], null, deps, plan({ limits }))), 'capacity');
  assert.deepEqual(bootRows(db).map((r) => r.key), ['pixel_avd']);
});

test('a retried take --boot of a held emulator whose boot is still in progress waits for it: same console port, no second start', () => {
  const { db, deps } = setup();
  takeAndStart(db, { type: 'run', id: 'a' }, ['pixel-emu'], deps);
  const retry = plan();
  take(db, inv, { type: 'run', id: 'a' }, ['pixel-emu'], null, deps, retry); // adb does not list it yet
  assert.deepEqual(retry.targets, [{ resource: 'pixel-emu', platform: 'android', key: 'pixel_avd', serial: 'emulator-5554', port: 5554, resume: true }]);
  assert.deepEqual(bootRows(db).map((r) => r.port), [5554]);
});

// Source: a take --boot waited for a boot that another call had recorded and never started.
test('a recorded boot is claimed by the first call of its owner that reaches it, by none once the lease is gone, and its row goes with the lease', () => {
  const { db, deps } = setup();
  const a = { type: 'run', id: 'a' } as const;
  const planned = (at: string) => {
    const p = plan();
    const own = take(db, inv, a, ['pixel-emu'], null, { ...deps, now: () => at }, p);
    return { target: p.targets[0]!, row: p.rows[0]!, own };
  };
  const [first, retry] = [planned('2026-11-16T00:00:00Z'), planned('2026-11-16T00:00:10Z')];
  assert.equal(retry.target.resume, undefined); // nobody has started it: nothing to wait for
  assert.equal(claimBoot(db, first.target, first.own, first.row, '2026-11-16T00:00:20Z')!.booted_at, '2026-11-16T00:00:20Z');
  assert.equal(claimBoot(db, retry.target, retry.own, retry.row, '2026-11-16T00:00:30Z'), null);
  const failed = bootRows(db); // the first call fails and cannot end the device
  db.exec('DELETE FROM booted');
  shutdownRows(db, failed, io([], true), '2026-11-16T00:00:40Z');
  assert.equal(code(() => claimBoot(db, retry.target, retry.own, retry.row, '2026-11-16T00:00:50Z')), 'boot-failed');

  const late = planned('2026-11-16T00:06:00Z'); // past boot_timeout_sec and not running: planned again
  db.exec('DELETE FROM leases');
  assert.equal(code(() => claimBoot(db, late.target, late.own, late.row, '2026-11-16T00:06:10Z')), 'boot-failed');
  sweep(db, deps);
  assert.deepEqual(bootRows(db), []);
});

test('a retried take --boot of a simulator that is still Booting waits for it with bootstatus and does not boot it again', () => {
  const { db, deps } = setup({ booted: () => new Set(['B7E4D21A-3C58-4F09-9D6E-1A2F8C40B7D3']) });
  takeAndStart(db, { type: 'run', id: 'a' }, ['iphone-16'], { ...deps, booted: () => new Set() });
  const retry = plan();
  take(db, inv, { type: 'run', id: 'a' }, ['iphone-16'], null, deps, retry);
  assert.equal(retry.targets[0]!.resume, true);
});

test('a boot older than boot_timeout_sec is not resumed: the device is started again', () => {
  const { db, deps } = setup();
  takeAndStart(db, { type: 'run', id: 'a' }, ['pixel-emu'], deps);
  const later = plan();
  take(db, inv, { type: 'run', id: 'a' }, ['pixel-emu'], null, { ...deps, now: () => '2026-11-16T00:06:00Z' }, later);
  assert.equal(later.targets[0]!.resume, undefined);
});

// Source: a killed take --boot left a simulator that a later one answered with, unbooted. Here the second call plans the boot again before
// simctl reports the simulator, and neither call sees the boot finish.
test('a simulator whose boot two calls of its holder began, both killed since, is waited for by a take --boot after boot_timeout_sec', () => {
  const { db, deps } = setup();
  const a = { type: 'run', id: 'a' } as const;
  const [first, second, later] = [plan(), plan(), plan()];
  claimBoot(db, { resource: 'iphone-16', platform: 'ios', key: 'B7E4D21A-3C58-4F09-9D6E-1A2F8C40B7D3', serial: null, port: null }, take(db, inv, a, ['iphone-16'], null, deps, first), first.rows[0], deps.now());
  take(db, inv, a, ['iphone-16'], null, deps, second);
  take(db, inv, a, ['iphone-16'], null, { ...deps, booted: () => new Set(['B7E4D21A-3C58-4F09-9D6E-1A2F8C40B7D3']), now: () => '2026-11-16T00:06:00Z' }, later);
  assert.deepEqual(later.targets.map((t) => [t.resource, t.resume]), [['iphone-16', true]]);
});

// Source: a caller of `take --boot` got an emulator another run had booted minutes before, listed as booted, with that run's app still open.
const leftRunning = () => {
  const s = setup();
  takeAndStart(s.db, { type: 'run', id: 'a' }, ['pixel-emu'], s.deps);
  s.db.exec('DELETE FROM leases'); // given back with --keep-booted
  return { ...s, deps: { ...s.deps, booted: () => new Set(['pixel_avd']) } };
};
const RESTART: BootTarget = { resource: 'pixel-emu', platform: 'android', key: 'pixel_avd', serial: 'emulator-5554', port: 5554, restart: true };

test('a take --boot killed before it restarted a left-running emulator plans the restart again when its holder retries', () => {
  const { db, deps } = leftRunning();
  const b = { type: 'run', id: 'b' } as const;
  const [first, retry, ended] = [plan(), plan(), plan()];
  take(db, inv, b, ['pixel-emu'], null, deps, first);
  assert.deepEqual(first.targets, [RESTART]);
  take(db, inv, b, ['pixel-emu'], null, deps, retry);
  assert.deepEqual(retry.targets, [RESTART]);
  take(db, inv, b, ['pixel-emu'], null, deps); // without --boot: the holder's own mark stays
  take(db, inv, b, ['pixel-emu'], null, { ...deps, booted: () => new Set() }, ended); // killed after the old emulator had ended
  assert.deepEqual(ended.targets, [RESTART]);
});

// Source: README, a device you hold that already runs is left alone. After its id was renamed in inventory.yaml, a take --boot of the new
// one ended the emulator its owner held under the old one, with the app that ran in it.
const renamed = { ...inv, devices: inv.devices.map((d) => (d.avd === 'pixel_avd' ? { ...d, id: 'warm-emu' } : d)) };

test('a take --boot of the new id of an emulator its owner holds under the old one leaves it running, also while it still boots', () => {
  for (const running of [['pixel_avd'], []]) {
    const { db, deps } = setup();
    const a = { type: 'run', id: 'a' } as const;
    takeAndStart(db, a, ['pixel-emu'], deps);
    const p = plan();
    take(db, renamed, a, ['warm-emu'], null, { ...deps, booted: () => new Set(running) }, p);
    assert.deepEqual(p.targets, [{ resource: 'warm-emu', platform: 'android', key: 'pixel_avd', serial: 'emulator-5554', port: 5554, resume: true }]);
  }
});

// Source: a take of a device its owner holds succeeds as before once the id of another owner has moved to it. Before, a retry with --boot left
// the emulator running.
const newIds: Record<string, string> = { 'pixel-emu': 'pixel-emu-2', 'pixel-emu-2': 'pixel-emu' };
const exchanged = { ...inv, devices: inv.devices.map((d) => ({ ...d, id: newIds[d.id] ?? d.id })) };
const heldByB = () => {
  const { db, deps } = setup();
  const b = { type: 'run', id: 'b' } as const;
  take(db, inv, { type: 'run', id: 'a' }, ['pixel-emu-2'], null, deps);
  takeAndStart(db, b, ['pixel-emu'], deps);
  return { db, b, deps: { ...deps, booted: () => new Set(['pixel_avd']) } };
};
const TARGET = { resource: 'pixel_avd', platform: 'android', key: 'pixel_avd', serial: 'emulator-5554', port: 5554 };

test('a take --boot of an emulator its owner holds leaves it running after its id changed places with the one of another owner', () => {
  const { db, b, deps } = heldByB();
  const p = plan();
  take(db, exchanged, b, ['pixel-emu-2'], null, deps, p);
  assert.deepEqual(p.targets, [{ ...TARGET, resume: true }]);
});

// Source: README, an adopt answers with a device whose shutdown failed as it runs, and from then on reap leaves it to its holder.
test('after its id changed places with the one of another owner, reap leaves an emulator that its owner adopted once its shutdown had failed', () => {
  const { db, b, deps } = heldByB();
  db.exec('UPDATE booted SET due = 1');
  adopt(db, exchanged, b, 'pixel-emu-2', deps);
  const log: string[] = [];
  assert.deepEqual(reap(db, DEFAULT_LIMITS, new Set(['pixel_avd']), new Set(['android']), io(log), deps.now(), alive), []);
  assert.deepEqual(log, []);
});

// Source: README, take --boot restarts an emulator that its last holder left running. An adopt of the same owner, made while a call has that
// restart still to do, leaves it to that call, as it does before the ids change places.
test('after its id changed places with the one of another owner, an adopt of an emulator its owner holds keeps the restart that is due', () => {
  const { db, b, deps } = heldByB();
  db.prepare('UPDATE booted SET due = ?').run(RESTART_DUE);
  adopt(db, exchanged, b, 'pixel-emu-2', deps);
  const p = plan();
  take(db, exchanged, b, ['pixel-emu-2'], null, deps, p);
  assert.deepEqual(p.targets, [{ ...TARGET, restart: true }]);
});

// Source: README, take --boot restarts an emulator its last holder left running. After an id had moved to such an emulator in inventory.yaml,
// the owner that held the id for another device got it as it ran, with the apps of the run that had left it. dibs 0.3.0 recorded no device.
// A listed id can be the AVD name of the emulator it moves to: the lease of the other device then has a name of this one.
const avdNamed = (avd: string) => ({ ...inv, devices: inv.devices.filter((d) => d.avd === avd).map((d) => ({ ...d, id: 'pixel_avd_2' })) });
const leftByB = () => {
  const { db, deps } = setup();
  const [a, b] = [{ type: 'run', id: 'a' }, { type: 'run', id: 'b' }] as const;
  takeAndStart(db, b, ['pixel-emu-2'], deps);
  afterGive(db, give(db, b, [], false), true, deps.now());
  const running = (...avds: string[]) => ({ ...deps, booted: () => new Set(avds) });
  return { db, a, one: running('pixel_avd_2'), both: running('pixel_avd', 'pixel_avd_2') };
};
const LEFT = { platform: 'android', key: 'pixel_avd_2', serial: 'emulator-5554', port: 5554 };
for (const [when, id, before, after, start, recorded] of [
  ["the owner's lease is one of this dibs", 'pixel-emu', inv, exchanged, true, true],
  ["the owner's lease is one of dibs 0.3.0", 'pixel-emu', inv, exchanged, true, false],
  ["the owner's lease is one of dibs 0.3.0 that booted nothing", 'pixel-emu', inv, exchanged, false, false],
  ['the id is the AVD name of that emulator', 'pixel_avd_2', avdNamed('pixel_avd'), avdNamed('pixel_avd_2'), true, true],
] as const) {
  test(`a take --boot of an id that moved restarts the emulator another run left there, once, when ${when}`, () => {
    const { db, a, one, both } = leftByB();
    if (start) takeAndStart(db, a, [id], one, before);
    else take(db, before, a, [id], null, one);
    if (!recorded) db.exec('DELETE FROM leased_devices');
    const [first, retry] = [plan(), plan()];
    const now = start ? both : one;
    take(db, after, a, [id], null, now, first);
    assert.deepEqual(first.targets, [{ ...LEFT, resource: id, restart: true }]);
    db.exec('UPDATE booted SET due = 0'); // the restart has begun
    take(db, after, a, [id], null, now, retry);
    assert.deepEqual(retry.targets, [{ ...LEFT, resource: id, resume: true }]);
  });
}

// Source: README, take --saved is busy while another call of the same owner uses the emulator. The call here boots the one the id has moved from.
test('after an id moved to the emulator with that AVD name, a take --saved is not busy because of a call that boots the one it moved from', () => {
  const { db, a, one, both } = leftByB();
  take(db, avdNamed('pixel_avd'), a, ['pixel_avd_2'], null, one, plan({ call: '1:' }));
  const p = plan({ call: '2:', saved: { mode: 'headless', has: () => true } });
  take(db, avdNamed('pixel_avd_2'), a, ['pixel_avd_2'], null, both, p);
  assert.deepEqual(p.targets, [{ ...LEFT, resource: 'pixel_avd_2', restart: true }]);
});

// Source: README, a device you hold that already runs is left alone. The restart was still due for run b, whose take --boot had been killed. Run a
// got the emulator as it ran, and its later take --boot ended the apps it had opened there.
test('after an id moved to the emulator with that AVD name and its owner took it as it runs, a take --boot of that owner leaves it running', () => {
  const { db, a, one, both } = leftByB();
  takeAndStart(db, a, ['pixel_avd_2'], one, avdNamed('pixel_avd'));
  db.prepare("UPDATE booted SET due = ? WHERE key = 'pixel_avd_2'").run(RESTART_DUE);
  take(db, avdNamed('pixel_avd_2'), a, ['pixel_avd_2'], null, both);
  const p = plan();
  take(db, avdNamed('pixel_avd_2'), a, ['pixel_avd_2'], null, both, p);
  assert.deepEqual(p.targets, [{ ...LEFT, resource: 'pixel_avd_2', resume: true }]);
});

// Source: README, a device you hold that already runs is left alone. Up to 0.2.2 dibs recorded no device with a lease, and a take by a pin that
// was added later gave the boot record the name of the pin, while the lease kept the AVD name. The owner can also have a lease of another
// device whose id moves to this one.
for (const [by, id, catalog, more] of [
  ['its id', 'pixel-emu', inv, []],
  ['an id that it held for another device and that moved there', 'pixel-emu-2', exchanged, ['pixel-emu-2']],
] as const) {
  test(`a take --boot by ${by} leaves an emulator running that its owner holds by its AVD name under a lease of dibs 0.2.2`, () => {
    const { db, deps } = setup();
    const a = { type: 'run', id: 'a' } as const;
    takeAndStart(db, a, ['pixel_avd'], deps, { ...inv, devices: [{ id: 'pixel_avd', platform: 'android', type: 'sim', avd: 'pixel_avd' }] });
    if (more.length) take(db, inv, a, [...more], null, deps);
    db.exec("DELETE FROM leased_devices; UPDATE booted SET resource = 'pixel-emu'");
    const p = plan();
    take(db, catalog, a, [id], null, { ...deps, booted: () => new Set(['pixel_avd']) }, p);
    assert.deepEqual(p.targets.map((t) => [t.key, t.serial, t.resume]), [['pixel_avd', 'emulator-5554', true]]);
  });
}

// Source: README, the lease of a failed boot stays with its owner until the device is down. That lease is no boot to wait for.
test('a take --boot of the new id starts the emulator again while a failed call of its owner shuts it down under the old one', () => {
  const { db, deps } = setup();
  const a = { type: 'run', id: 'a' } as const;
  const [failed, next] = [plan({ call: '1:' }), plan({ call: '2:' })];
  const own = take(db, inv, a, ['pixel-emu'], null, deps, failed);
  claimBoot(db, failed.targets[0]!, own, failed.rows[0], deps.now());
  db.exec('UPDATE booted SET due = 1');
  take(db, renamed, a, ['warm-emu'], null, { ...deps, booted: () => new Set(['pixel_avd']) }, next);
  assert.deepEqual(next.targets, [{ ...RESTART, resource: 'warm-emu' }]);
});

test('a take of the new id without --boot leaves the restart that its owner\'s take --boot of the old id still has to make', () => {
  const { db, deps } = leftRunning();
  const b = { type: 'run', id: 'b' } as const;
  take(db, inv, b, ['pixel-emu'], null, deps, plan()); // killed before it restarted the emulator
  take(db, renamed, b, ['warm-emu'], null, deps);
  const retry = plan();
  take(db, renamed, b, ['warm-emu'], null, deps, retry);
  assert.deepEqual(retry.targets, [{ ...RESTART, resource: 'warm-emu' }]);
});

test('an emulator adopted, or taken without --boot, while its restart was still due is its holder\'s own: a later take --boot does not restart it', () => {
  for (const hold of ['adopt', 'take'] as const) {
    const { db, deps } = leftRunning();
    take(db, inv, { type: 'run', id: 'b' }, ['pixel-emu'], null, deps, plan());
    db.exec('DELETE FROM leases'); // b died before it restarted the emulator
    const c = { type: 'run', id: 'c' } as const;
    if (hold === 'adopt') adopt(db, inv, c, 'pixel-emu', deps);
    else take(db, inv, c, ['pixel-emu'], null, deps);
    const again = plan();
    take(db, inv, c, ['pixel-emu'], null, deps, again);
    assert.equal(again.targets.some((t) => t.restart), false, hold);
  }
});

// Booted by dibs, given back at 10:00 (with --keep-booted, or by a give whose shutdown fails) and adopted by run b at 10:29.
const adopted = (keep = true, catalog = inv) => {
  const { db, deps } = setup();
  const a = { type: 'run', id: 'a' } as const;
  const b = { type: 'run', id: 'b' } as const;
  const running = new Set(['B7E4D21A-3C58-4F09-9D6E-1A2F8C40B7D3']);
  const log: string[] = [];
  takeAndStart(db, a, ['iphone-16'], deps);
  shutdownRows(db, afterGive(db, give(db, a, [], false), keep, '2026-11-16T10:00:00Z'), io([], true), '2026-11-16T10:00:00Z');
  adopt(db, catalog, b, 'B7E4D21A-3C58-4F09-9D6E-1A2F8C40B7D3', { ...deps, booted: () => running, now: () => '2026-11-16T10:29:00Z' });
  const reapAt = (time: string) => reap(db, { ...DEFAULT_LIMITS, idle_minutes: 30 }, running, new Set(['ios']), io(log), time, alive);
  return { db, deps: { ...deps, booted: () => running }, b, log, reapAt };
};

// Source: a device adopted and then given back with --keep-booted was shut down at once instead of after limits.idle_minutes.
const pinnedSince = { ...inv, devices: inv.devices.map((d) => (d.udid === 'B7E4D21A-3C58-4F09-9D6E-1A2F8C40B7D3' ? { ...d, id: 'warm-sim' } : d)) };
for (const [state, keep, catalog, name] of [
  ['its last holder left running', true, inv, 'iphone-16'],
  ['whose shutdown failed', false, inv, 'iphone-16'],
  ['that was pinned under another name since', true, pinnedSince, 'warm-sim'],
] as const) {
  test(`an adopted simulator dibs booted, ${state}, is left alone while it is held and for the whole idle time after give --keep-booted`, () => {
    const { db, b, log, reapAt } = adopted(keep, catalog);
    assert.deepEqual(reapAt('2026-11-16T10:45:00Z'), []);
    afterGive(db, give(db, b, [], false), true, '2026-11-16T11:00:00Z');
    assert.deepEqual(reapAt('2026-11-16T11:29:59Z'), []);
    assert.deepEqual(log, []);
    assert.deepEqual(reapAt('2026-11-16T11:30:00Z'), [{ resource: name, ok: true }]);
    assert.deepEqual(log, ['xcrun simctl shutdown B7E4D21A-3C58-4F09-9D6E-1A2F8C40B7D3']);
  });
}

// Source: a device was shut down while run a still held it under the id it had before a rename in inventory.yaml: by the give of the new id,
// or by reap after a give --keep-booted. 'by an older dibs': the record as that give left it, idle, before dibs looked for the other name.
for (const [how, giveNew] of [
  ['--keep-booted', (db, a) => afterGive(db, give(db, a, ['warm-sim'], false), true, '2026-11-16T10:00:00Z')],
  ['and not --keep-booted', (db, a) => afterGive(db, give(db, a, ['warm-sim'], false), false, '2026-11-16T10:00:00Z')],
  ['by an older dibs', (db) => {
    db.exec("DELETE FROM leases WHERE resource = 'warm-sim'");
    db.exec("UPDATE booted SET idle_since = '2026-11-16T10:00:00Z'");
    return [];
  }],
] as [string, (db: DatabaseSync, a: Owner) => unknown[]][]) {
  test(`a simulator held under its old and its new id, whose new id is given back ${how}, runs on until its owner gives the old one back too`, () => {
    const { db, deps } = setup();
    const a: Owner = { type: 'run', id: 'a' };
    const running = new Set(['B7E4D21A-3C58-4F09-9D6E-1A2F8C40B7D3']);
    const log: string[] = [];
    const reapAt = (time: string) => reap(db, { ...DEFAULT_LIMITS, idle_minutes: 30 }, running, new Set(['ios']), io(log), time, alive);
    takeAndStart(db, a, ['iphone-16'], deps);
    take(db, pinnedSince, a, ['warm-sim'], null, { ...deps, booted: () => running });
    assert.deepEqual(giveNew(db, a), []); // nothing to shut down
    assert.deepEqual(reapAt('2026-11-16T11:00:00Z'), []);
    afterGive(db, give(db, a, ['iphone-16'], false), true, '2026-11-16T12:00:00Z');
    assert.deepEqual(reapAt('2026-11-16T12:29:59Z'), []); // the whole idle time counts from the last give
    assert.deepEqual(log, []);
    reapAt('2026-11-16T12:30:00Z');
    assert.deepEqual(log, ['xcrun simctl shutdown B7E4D21A-3C58-4F09-9D6E-1A2F8C40B7D3']);
  });
}

// Source: README, dibs give shuts down only what dibs started. Run a gives the new id back before its take --boot has started the simulator.
test('a simulator held under its old and its new id that dibs planned to boot and never started is not shut down by either give', () => {
  const { db, deps } = setup();
  const a: Owner = { type: 'run', id: 'a' };
  take(db, inv, a, ['iphone-16'], null, deps);
  take(db, pinnedSince, a, ['warm-sim'], null, deps, plan());
  for (const id of ['warm-sim', 'iphone-16']) assert.deepEqual(afterGive(db, give(db, a, [id], false), false, deps.now()), []);
});

// Source: the ask that dibs asks no tool to shut down a device that no dibs call has started. The adopt under the new id made the record of the
// planned boot one of a finished boot, and the give ended the simulator that someone had started by hand.
test('a simulator that dibs planned to boot and someone started by hand is not shut down by a give after its owner adopted it under its new id', () => {
  const { db, deps } = setup();
  const a: Owner = { type: 'run', id: 'a' };
  take(db, inv, a, ['iphone-16'], null, deps, plan());
  adopt(db, pinnedSince, a, 'warm-sim', { ...deps, booted: () => new Set(['B7E4D21A-3C58-4F09-9D6E-1A2F8C40B7D3']) });
  assert.deepEqual(afterGive(db, give(db, a, [], false), false, deps.now()), []);
});

// Run a boots the simulator SE under the id phone. Then phone is the simulator PRO_MAX in inventory.yaml.
const idIs = (id: string, udid: string) => validateInventory({ devices: [{ id, platform: 'ios', type: 'sim', udid }] });
const phoneIs = (udid: string) => idIs('phone', udid);
const movedId = () => {
  const { db, deps } = setup();
  const log: string[] = [];
  const reapAt = (time: string) => reap(db, { ...DEFAULT_LIMITS, idle_minutes: 30 }, new Set([SE, PRO_MAX]), new Set(['ios']), io(log), time, alive);
  takeAndStart(db, { type: 'run', id: 'a' }, ['phone'], deps, phoneIs(SE));
  const takeMoved = (owner: Owner) => takeAndStart(db, owner, ['phone'], deps, phoneIs(PRO_MAX));
  const giveBack = (owner: Owner, keep: boolean, time: string) => shutdownRows(db, afterGive(db, give(db, owner, [], false), keep, time), io(log), time);
  return { db, deps, log, reapAt, takeMoved, giveBack };
};

// Source: while run b held the moved id, reap never ended the simulator that run a had left, and the give of run b ended that one, not its own.
test('a simulator left running under an id that run b holds for another one by now is ended by reap after its idle time', () => {
  const { log, reapAt, takeMoved, giveBack } = movedId();
  giveBack({ type: 'run', id: 'a' }, true, '2026-11-16T10:00:00Z');
  takeMoved({ type: 'run', id: 'b' });
  assert.deepEqual(reapAt('2026-11-16T10:29:59Z'), []);
  assert.deepEqual(reapAt('2026-11-16T10:30:00Z'), [{ resource: SE, ok: true }]);
  assert.deepEqual(log, [`xcrun simctl shutdown ${SE}`]);
});

test('the give of an id that moved to another simulator ends that one, and not the one another run left running under the id', () => {
  const { db, log, takeMoved, giveBack } = movedId();
  giveBack({ type: 'run', id: 'a' }, true, '2026-11-16T10:00:00Z');
  takeMoved({ type: 'run', id: 'b' });
  assert.deepEqual(giveBack({ type: 'run', id: 'b' }, false, '2026-11-16T10:10:00Z'), [{ resource: 'phone', ok: true }]);
  assert.deepEqual(log, [`xcrun simctl shutdown ${PRO_MAX}`]);
  assert.deepEqual(bootRows(db).map((r) => [r.key, r.idle_since]), [[SE, '2026-11-16T10:00:00Z']]);
});

// Source: an owner that took a moved id again had one lease for two simulators, and its give ended only the first.
test('the give of one lease of two simulators ends both, and each stays leased until it is down', () => {
  const { db, takeMoved } = movedId();
  const a: Owner = { type: 'run', id: 'a' };
  takeMoved(a);
  const claimed = afterGive(db, give(db, a, [], false), false, '2026-11-16T10:00:00Z');
  const leased: string[][] = []; // at each shutdown
  const shut = shutdownRows(db, claimed, { ...io([]), tool: () => (leased.push(db.prepare('SELECT resource FROM leases ORDER BY taken_at, resource').all().map((l) => String(l.resource))), '') }, '2026-11-16T10:00:00Z');
  assert.deepEqual(shut, [{ resource: SE, ok: true }, { resource: PRO_MAX, ok: true }]);
  assert.deepEqual(leased, [[PRO_MAX, SE], [PRO_MAX]]);
  assert.deepEqual([db.prepare('SELECT * FROM leases').all(), bootRows(db)], [[], []]);
});

test('two simulators of one lease given back with --keep-booted are both ended by the first reap after the idle time', () => {
  const { reapAt, takeMoved, giveBack } = movedId();
  takeMoved({ type: 'run', id: 'a' });
  giveBack({ type: 'run', id: 'a' }, true, '2026-11-16T10:00:00Z');
  assert.deepEqual(reapAt('2026-11-16T10:29:59Z'), []);
  assert.deepEqual(reapAt('2026-11-16T10:30:00Z'), [{ resource: SE, ok: true }, { resource: PRO_MAX, ok: true }]);
});

// Source: README, after a shutdown that failed the next reap tries again. Here the owner also leased each simulator by its udid, and the claim
// under that name failed: with "UNIQUE constraint failed" in the give, or in every call after a give --keep-booted.
for (const keep of [false, true]) {
  test(`two simulators of one lease that are also leased by udid and failed to shut down are ended after its give${keep ? ' --keep-booted' : ''}`, () => {
    const { db, deps, log, reapAt } = movedId();
    const a: Owner = { type: 'run', id: 'a' };
    const time = '2026-11-16T10:00:00Z';
    // As a failed boot leaves it when its shutdown fails too.
    const failToEnd = (udid: string) => {
      take(db, idIs(udid, udid), a, [udid], null, deps);
      takeAndStart(db, a, ['phone'], deps, phoneIs(udid));
      db.prepare('UPDATE booted SET due = 1 WHERE key = ?').run(udid);
      const res = shutdownRows(db, bootRows(db).filter((r) => r.key === udid), { ...io([]), tool: () => { throw new Error('simctl failed'); } }, time);
      assert.deepEqual(res, [{ resource: 'phone', ok: false, error: 'simctl failed' }]);
    };
    failToEnd(SE);
    failToEnd(PRO_MAX);
    shutdownRows(db, afterGive(db, give(db, a, ['phone'], false), keep, time), io(log), time);
    reapAt(time);
    reapAt(time);
    assert.deepEqual(log, [SE, PRO_MAX].map((udid) => `xcrun simctl shutdown ${udid}`));
    assert.deepEqual(db.prepare('SELECT owner_id FROM leases').all().map((l) => l.owner_id), ['a', 'a']);
  });
}

// Source: CHANGELOG, a moved id that its owner takes again without a give keeps both devices. A lease of dibs 0.3.0 has no device recorded.
test('a lease of dibs 0.3.0 whose owner takes the moved id again keeps both simulators up until its give', () => {
  const { db, log, reapAt, takeMoved, giveBack } = movedId();
  db.exec('DELETE FROM leased_devices');
  takeMoved({ type: 'run', id: 'a' });
  for (const time of ['2026-11-16T10:00:00Z', '2026-11-16T11:00:00Z']) assert.deepEqual(reapAt(time), []);
  giveBack({ type: 'run', id: 'a' }, false, '2026-11-16T11:00:00Z');
  assert.deepEqual(log, [SE, PRO_MAX].map((udid) => `xcrun simctl shutdown ${udid}`));
});

// Source: README, a device dibs booted that nobody holds is shut down after limits.idle_minutes; one freed by doctor --fix ran on for good.
test('an adopted simulator dibs booted whose old run lease doctor --fix frees is idle from then on, and reap ends it after the idle time', () => {
  const { db, deps, log, reapAt } = adopted();
  const { fixed } = doctor(db, inv, { ...deps, now: () => '2026-11-17T10:29:00Z' }, true);
  assert.deepEqual(fixed.map((l) => [l.resource, l.owner_id]), [['iphone-16', 'b']]);
  assert.deepEqual(reapAt('2026-11-17T10:58:59Z'), []);
  assert.deepEqual(log, []);
  assert.deepEqual(reapAt('2026-11-17T10:59:00Z'), [{ resource: 'iphone-16', ok: true }]);
});

test('an emulator booted longer ago than boot_timeout_sec is handed over running and is not planned, so the answer does not list it as booted', () => {
  const { db, deps } = leftRunning();
  const p = plan();
  take(db, inv, { type: 'run', id: 'b' }, ['pixel-emu'], null, { ...deps, now: () => '2026-11-16T00:05:00Z' }, p);
  assert.deepEqual(p.targets, []);
});

test('a restart claims the new boot once adb no longer lists the old emulator and its console and adb ports are free, and gives up as a failed boot', async () => {
  const steps = [
    { adb: 'List of devices attached\nemulator-5554\tdevice\n', lsof: '' },
    { adb: 'List of devices attached\n', lsof: 'p1\nn127.0.0.1:5554\n' },
    { adb: 'List of devices attached\n', lsof: 'p1\nn127.0.0.1:5555\n' },
    { adb: 'List of devices attached\n', lsof: '' },
  ];
  const restart = async (seen: typeof steps) => {
    const { db, deps } = leftRunning();
    const own = take(db, inv, { type: 'run', id: 'b' }, ['pixel-emu'], null, deps, plan());
    let poll = 0;
    const answer = () => seen[Math.min(poll, seen.length - 1)]!;
    const fake: BootIo = {
      ...io([]), now: () => poll * 1000, sleep: async () => void poll++,
      tool: (_t, cmd, args) => (cmd === 'lsof' ? answer().lsof : args.includes('emu') ? 'pixel_avd\nOK' : answer().adb),
    };
    const claimed = await endLeftRunning(db, RESTART, own, fake, () => '2026-11-16T00:02:00Z', 30);
    return { polls: poll, claimed, rows: bootRows(db) };
  };
  const done = await restart(steps);
  assert.equal(done.polls, 3); // claimed at the fourth answer, not before
  assert.deepEqual([done.claimed!.booted_at, done.claimed!.port, done.claimed!.due], ['2026-11-16T00:02:00Z', 5554, CHECK_DUE]);
  assert.deepEqual(done.rows.map((r) => ({ ...r })), [done.claimed]); // SQLite rows have no prototype
  await assert.rejects(restart(steps.slice(0, 2)), (e: MachineError) => e.code === 'boot-failed' && /not seen to end within 30s: port 5554 is still in use/.test(e.message));
});

// Source: review of the restart; a retry while the first call still runs restarted the same emulator twice.
test('of two calls restarting one emulator one claims the new boot, and the other neither starts nor kills it', async () => {
  const { db, deps } = leftRunning();
  const own = take(db, inv, { type: 'run', id: 'b' }, ['pixel-emu'], null, deps, plan());
  let running: 'old' | 'new' | null = 'old';
  const kills: string[] = [];
  let polls = 0;
  const fake: BootIo = {
    ...io([]), now: () => polls * 1000,
    sleep: async () => {
      if (++polls === 4 && running === 'old') running = null;
    },
    tool: (_t, cmd, args) => {
      if (args.includes('emu') && running === 'old' && kills.length) return ''; // a real one that is ending answers this, exit 0
      if (args.includes('kill')) kills.push(String(running));
      if (args.includes('emu')) return 'pixel_avd\nOK';
      return running === null ? '' : cmd === 'lsof' ? 'n127.0.0.1:5554\n' : 'emulator-5554\tdevice\n';
    },
  };
  const call = async () => {
    const claimed = await endLeftRunning(db, RESTART, own, fake, () => '2026-11-16T00:02:00Z');
    if (claimed) running = 'new';
    return claimed !== null;
  };
  assert.deepEqual((await Promise.all([call(), call()])).sort(), [false, true]);
  assert.equal(await call(), false); // a third call, after the claim
  assert.deepEqual(kills, ['old']);
});

// Source: the questions to adb before the kill hold no registry lock, so another call of the same holder can restart the emulator meanwhile.
test('a restart does not kill the emulator that another call has started again while this one asked adb for its name', async () => {
  const { db, deps, home } = leftRunning();
  const own = take(db, inv, { type: 'run', id: 'b' }, ['pixel-emu'], null, deps, plan());
  const killed: string[] = [];
  let clock = 0;
  const fake: BootIo = {
    ...io([]),
    now: () => (clock += 1000),
    tool: (_t, _cmd, args) => {
      if (args[0] === 'devices') return 'emulator-5554\tdevice\n';
      if (args.includes('kill')) return killed.push(args.join(' ')), 'OK';
      const other = new DatabaseSync(join(home, 'leases.db'), { timeout: 0 });
      other.exec("UPDATE booted SET booted_at = '2026-11-16T00:01:00Z'"); // the restart of the other call, whose own boot then failed
      other.close();
      return 'pixel_avd\nOK';
    },
  };
  await assert.rejects(endLeftRunning(db, RESTART, own, fake, () => '2026-11-16T00:02:00Z'), (e: MachineError) => e.code === 'boot-failed' && /another call has started it again/.test(e.message));
  assert.deepEqual(killed, []);
});

// Source: review of the claim; a call whose lease had been given back or swept still restarted the emulator, and exited 0 without a lease.
test('a call whose lease is gone neither ends nor restarts a left-running emulator, also when nobody else has leased it', async () => {
  const { db, deps } = leftRunning();
  const own = take(db, inv, { type: 'run', id: 'b' }, ['pixel-emu'], null, deps, plan());
  db.exec('DELETE FROM leases');
  const log: string[] = [];
  await assert.rejects(endLeftRunning(db, RESTART, own, io(log), () => '2026-11-16T00:02:00Z'), (e: MachineError) => e.code === 'boot-failed' && /lease is gone/.test(e.message));
  assert.deepEqual(log, []);
  assert.equal(bootRows(db)[0]!.booted_at, '2026-11-16T00:00:00Z');
});

test('resuming a boot starts no emulator and waits for sys.boot_completed on the recorded serial', async () => {
  const log: string[] = [];
  let started = 0;
  const fake: BootIo = { ...io(log), startEmulator: () => { started++; return { exited: () => false, kill: () => {} }; }, tool: (_t, cmd, args) => { log.push([cmd, ...args].join(' ')); return args.includes('avd') ? 'pixel_avd\nOK' : '1'; } };
  await bootDevice({ resource: 'pixel-emu', platform: 'android', key: 'pixel_avd', serial: 'emulator-5554', port: 5554, resume: true }, fake, { headless: false, timeoutSec: 30, logPath: '/dev/null' });
  assert.equal(started, 0);
  assert.ok(log.includes('adb -s emulator-5554 shell getprop sys.boot_completed'));
});

// Source: another call may still wait for the emulator, so only the caller of bootDevice can tell whether it has to end.
test('a boot that times out leaves the emulator process to the caller, who ends it although adb does not list it', async () => {
  const p = spawn('sleep', ['60'], { detached: true, stdio: 'ignore' });
  const ended = new Promise((res) => p.on('exit', (_, signal) => res(signal)));
  let t = 0;
  let proc: EmulatorProcess | undefined;
  const fake: BootIo = { ...io([]), now: () => (t += 20_000), startEmulator: () => ({ pid: p.pid, exited: () => false, kill: () => p.kill() }), tool: () => { throw new MachineError('probe-failed', 'adb: device not found', { tool: 'adb', kind: 'failed' }); } };
  const emulator: BootTarget = { resource: 'pixel-emu', platform: 'android', key: 'pixel_avd', serial: 'emulator-5554', port: 5554 };
  await assert.rejects(
    bootDevice(emulator, fake, { headless: true, timeoutSec: 30, logPath: '/dev/null', started: (e) => (proc = e) }),
    (e: MachineError) => e.code === 'boot-failed',
  );
  assert.equal(p.killed, false);
  await endEmulator(emulator, proc!, fake);
  assert.equal(await ended, 'SIGTERM');
});

test('reap starts the idle time of a device whose owner died, for a caller that never takes', () => {
  const { db, deps } = setup();
  takeAndStart(db, { type: 'checkout', id: '/gone' }, ['iphone-16'], deps);
  const dead = { ...alive, pathExists: () => false, processStart: () => null };
  reap(db, DEFAULT_LIMITS, new Set(['B7E4D21A-3C58-4F09-9D6E-1A2F8C40B7D3']), new Set(['ios']), io([]), '2026-11-16T03:00:00Z', dead);
  assert.equal(bootRows(db)[0]!.idle_since, '2026-11-16T03:00:00Z');
  assert.deepEqual(db.prepare('SELECT * FROM leases').all(), []);
});

// Source: the lease dibs holds while it shuts a device down keeps the device busy. A reap that cannot probe its platform cannot end it.
test('reap leaves the lease of a killed shutdown alone when it did not probe that platform', () => {
  const { db, deps } = setup();
  const a = { type: 'run', id: 'a' } as const;
  takeAndStart(db, a, ['pixel-emu'], deps);
  afterGive(db, give(db, a, [], false), false, deps.now()); // and no shutdown follows
  const dead = { ...alive, processStart: () => null };
  reap(db, DEFAULT_LIMITS, new Set(), new Set(['ios']), io([]), '2026-11-16T00:01:00Z', dead);
  assert.equal(code(() => take(db, inv, { type: 'run', id: 'b' }, ['pixel-emu'], null, { ...deps, ...dead }, plan())), 'busy');
});

// Source: AGENTS.md, a probe that cannot answer is an error.
test('a take whose second look for a missed emulator cannot answer is a probe error, not a running emulator', () => {
  const { db, deps } = setup();
  const a = { type: 'run', id: 'a' } as const;
  takeAndStart(db, a, ['pixel-emu'], deps);
  const later = { ...deps, listening: lsofFails, now: () => '2026-11-16T00:11:00Z' };
  assert.equal(code(() => take(db, inv, a, ['pixel-emu'], null, later, plan())), 'probe-failed');
});
