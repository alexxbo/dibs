// Intent: `take --boot` boots what it leases and answers when it is ready, `give` shuts down only what dibs booted, idle devices are shut
// down after limits.idle_minutes, a boot past the cap or the memory budget is refused, and `doctor` reports what simctl cannot use.
// The tools are stateful stand-ins (stubLifecycle): no test boots a real simulator or emulator. The cases on the machine of controlled.ts
// drive the boot module on its clock; processMachine() starts dibs, for the command line, env, doctor, run and a replaced stand-in.
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { simulatorHygiene } from '../src/hygiene.ts';
import { openRegistry } from '../src/registry.ts';
import { machine } from './controlled.ts';
import { doomedWorktree, errorJson, expectExit, json } from './helpers.ts';
import { PRO_MAX, SE, ageIdle, calls, fixture, holders, idleSince, machine as processMachine, withBudget, type Booting } from './machine.ts';

test('take --boot boots a shut-down simulator with simctl boot then bootstatus -b, and give shuts it down again', async () => {
  const m = processMachine();
  const r = await m.dibs(['take', 'ios:iphone', '--boot', '--run', 'a']);
  expectExit(r, 0);
  assert.equal(json(r).leases[0].resource, PRO_MAX);
  assert.deepEqual(json(r).booted, [{ resource: PRO_MAX, platform: 'ios', serial: null }]);
  assert.deepEqual(calls(m, /simctl (boot|bootstatus)/), [`xcrun simctl boot ${PRO_MAX}`, `xcrun simctl bootstatus ${PRO_MAX} -b`]);
  assert.deepEqual(m.tools.booted(), [PRO_MAX]);

  const g = await m.dibs(['give', '--run', 'a']);
  expectExit(g, 0);
  assert.deepEqual(json(g).shutdown, [{ resource: PRO_MAX, ok: true }]);
  assert.deepEqual(m.tools.booted(), []);
});

// Source: src/boot.ts accepts simctl exit 149 from boot as "another call booted it already", and the next step waits for it.
test('take --boot accepts simctl boot exit 149 (booted by another call first) and gets the simulator once it is up', async () => {
  const m = machine();
  m.tools.set('boot-raced.txt');
  const r = await m.dibs(['take', 'ios:iphone', '--boot', '--run', 'a']);
  expectExit(r, 0);
  assert.equal(json(r).leases[0].resource, PRO_MAX);
  assert.deepEqual(calls(m, /simctl (boot|bootstatus)/), [`xcrun simctl boot ${PRO_MAX}`, `xcrun simctl bootstatus ${PRO_MAX} -b`]);
  assert.deepEqual(m.tools.booted(), [PRO_MAX]);
});

// Source: src/boot.ts accepts simctl exit 164 from shutdown as "already shut down". Xcode 27.3 answers 0 for a shutdown of a
// shut-down simulator (measured on Xcode 27.3 in December 2026); 164 is the answer dibs was written for, and the give must not fail on either.
test('give accepts simctl shutdown exit 164 (already shut down by hand) and gives the lease back', async () => {
  const m = machine();
  expectExit(await m.dibs(['take', 'ios:iphone', '--boot', '--run', 'a']), 0);
  m.tools.set('ios-booted.txt');
  m.tools.set('shutdown-already.txt', '164');
  const g = await m.dibs(['give', '--run', 'a']);
  expectExit(g, 0);
  assert.deepEqual(json(g).shutdown, [{ resource: PRO_MAX, ok: true }]);
  assert.deepEqual(await holders(m), []);
});

test('give --keep-booted leaves the device running, and the next take of that class gets it without booting again', async () => {
  const m = machine();
  expectExit(await m.dibs(['take', 'ios:iphone', '--boot', '--run', 'a']), 0);
  expectExit(await m.dibs(['give', '--run', 'a', '--keep-booted']), 0);
  assert.deepEqual(m.tools.booted(), [PRO_MAX]);
  const b = await m.dibs(['take', 'ios:iphone', '--boot', '--run', 'b']);
  expectExit(b, 0);
  assert.equal(json(b).leases[0].resource, PRO_MAX);
  assert.deepEqual(json(b).booted, [{ resource: PRO_MAX, platform: 'ios', serial: null }]); // waited for, not booted again
  assert.equal(calls(m, /simctl boot /).length, 1);
});

test('give never shuts down a simulator dibs did not boot: one adopted while running stays running', async () => {
  const m = machine();
  m.tools.set('ios-booted.txt', SE); // somebody else booted it
  expectExit(await m.dibs(['adopt', SE, '--run', 'a']), 0);
  const g = await m.dibs(['give', '--run', 'a']);
  expectExit(g, 0);
  assert.equal(json(g).shutdown, undefined);
  assert.deepEqual(m.tools.booted(), [SE]);
  assert.equal(calls(m, /simctl shutdown/).length, 0);
});

test('a simulator booted by someone else is still refused with exit 6 under --boot', async () => {
  const m = machine();
  m.tools.set('ios-booted.txt', PRO_MAX);
  expectExit(await m.dibs(['take', PRO_MAX, '--boot', '--run', 'a']), 6);
  assert.equal(calls(m, /simctl boot /).length, 0);
});

test('an emulator starts on the first free even console port with -no-snapshot-save, its serial is recorded and checked, and give kills that serial', async () => {
  const m = processMachine('', { aqua: true });
  const r = await m.dibs(['take', 'Pixel_10', 'Medium_Tablet', '--boot', '--run', 'a']);
  expectExit(r, 0);
  assert.deepEqual(json(r).booted, [
    { resource: 'Pixel_10', platform: 'android', serial: 'emulator-5554' },
    { resource: 'Medium_Tablet', platform: 'android', serial: 'emulator-5556' },
  ]);
  const starts = calls(m, /^emulator -avd/);
  assert.equal(starts[0], 'emulator -avd Pixel_10 -port 5554 -no-snapshot-save');
  assert.equal(starts[1], 'emulator -avd Medium_Tablet -port 5556 -no-snapshot-save');
  assert.ok(calls(m, /adb -s emulator-5554 emu avd name/).length >= 1); // the answer is checked before it is given
  const env = json(await m.dibs(['env', '--run', 'a']));
  assert.equal(env.devices.find((d: { id: string }) => d.id === 'Pixel_10').booted_serial, 'emulator-5554');
  const sh = (await m.dibs(['env', '--run', 'a', '--format', 'sh'])).stdout;
  assert.match(sh, /export DIBS_SERIAL_PIXEL_10='emulator-5554'/);

  expectExit(await m.dibs(['give', '--run', 'a']), 0);
  assert.deepEqual(calls(m, /emu kill/).sort(), ['adb -s emulator-5554 emu kill', 'adb -s emulator-5556 emu kill']);
  assert.deepEqual(m.tools.emus(), {});
});

test('--headless, or no Aqua session, starts the emulator without a window and with swiftshader', async () => {
  const headless = machine('', { aqua: true });
  expectExit(await headless.dibs(['take', 'Pixel_10', '--boot', '--headless', '--run', 'a']), 0);
  assert.equal(calls(headless, /^emulator -avd/)[0], 'emulator -avd Pixel_10 -port 5554 -no-snapshot-save -no-window -gpu swiftshader_indirect');
  const ssh = machine('', { aqua: false });
  expectExit(await ssh.dibs(['take', 'Pixel_10', '--boot', '--run', 'a']), 0);
  assert.match(calls(ssh, /^emulator -avd/)[0]!, /-no-window -gpu swiftshader_indirect$/);
});

test('a console port with a listener, and its adb port, are skipped', async () => {
  const m = machine();
  m.tools.set('listening.txt', '5554\n5557\n');
  const r = await m.dibs(['take', 'Pixel_10', '--boot', '--run', 'a']);
  expectExit(r, 0);
  assert.equal(json(r).booted[0].serial, 'emulator-5558'); // 5554 listens, and 5557 is the adb port of 5556
});

test('a boot that would pass limits.max_booted is exit 14 and boots nothing; a simulator others booted counts', async () => {
  const m = machine('limits: {max_booted: 2}\n');
  m.tools.set('ios-booted.txt', SE);
  expectExit(await m.dibs(['take', PRO_MAX, '--boot', '--run', 'a']), 0);
  const r = await m.dibs(['take', 'Pixel_10', '--boot', '--run', 'a']);
  expectExit(r, 14);
  assert.equal(errorJson(r).error, 'capacity');
  assert.equal(calls(m, /^emulator -avd/).length, 0);
});

// Source: a take --boot or run --boot of a simulator exited 8 for a broken adb, which it asked only to count the running devices for the cap.
test('with a broken adb a simulator boots, and take and run say that the cap counts only the emulators dibs booted', async () => {
  const m = processMachine('limits: {max_booted: 2}\n');
  expectExit(await m.dibs(['take', 'Pixel_10', '--boot', '--run', 'e']), 0);
  m.tools.set('fail-adb.txt');
  const warning = /^the cap counts only the emulators that dibs booted, not others that may run: adb probe failed/;
  const r = await m.dibs(['take', SE, '--boot', '--run', 'a']);
  expectExit(r, 0);
  assert.deepEqual(json(r).booted, [{ resource: SE, platform: 'ios', serial: null }]);
  assert.equal(json(r).warnings.length, 1);
  assert.match(json(r).warnings[0], warning);
  const third = await m.dibs(['take', PRO_MAX, '--boot', '--run', 'b']);
  expectExit(third, 14);
  assert.match(errorJson(third).message, /the cap is 2; the cap counts only the emulators that dibs booted/);
  expectExit(await m.dibs(['give', '--run', 'a']), 0);
  const run = await m.dibs(['run', '--take', PRO_MAX, '--boot', '--run', 'b', '--', 'echo', 'tested']);
  expectExit(run, 0);
  assert.equal(run.stdout, 'tested\n'); // the warning stays out of what the command prints
  assert.match(run.stderr, new RegExp(warning.source, 'm'));
  expectExit(await m.dibs(['take', 'Medium_Tablet', '--boot', '--run', 'c']), 8);
});

test('a boot past limits.memory_budget_gb is exit 14, with the cost per device set by the user', async () => {
  const m = machine('limits: {memory_budget_gb: 5, cost_gb: {ios: 3, android: 4}}\n');
  expectExit(await m.dibs(['take', PRO_MAX, '--boot', '--run', 'a']), 0); // 3 GB
  const r = await m.dibs(['take', SE, '--boot', '--run', 'b']); // 6 GB
  expectExit(r, 14);
  assert.match(errorJson(r).message, /6 GB.*5 GB/);
  const cheap = machine('limits: {memory_budget_gb: 5, cost_gb: {ios: 1, android: 1}}\n');
  expectExit(await cheap.dibs(['take', PRO_MAX, SE, '--boot', '--run', 'a']), 0);
});

test('without --boot a take boots nothing and the cap does not apply', async () => {
  const m = machine('limits: {max_booted: 1}\n');
  expectExit(await m.dibs(['take', PRO_MAX, SE, 'Pixel_10', '--run', 'a']), 0);
  assert.equal(calls(m, /simctl boot |^emulator -avd/).length, 0);
});

test('--headless without --boot is a usage error', async () => {
  expectExit(await processMachine().dibs(['take', SE, '--headless', '--run', 'a']), 1);
});

test('reap shuts down a device dibs booted once it has been idle for limits.idle_minutes, and not before', async () => {
  const m = machine('limits: {idle_minutes: 30}\n');
  expectExit(await m.dibs(['take', SE, '--boot', '--run', 'a']), 0);
  expectExit(await m.dibs(['give', '--run', 'a', '--keep-booted']), 0);
  ageIdle(m.home, 29);
  assert.deepEqual(json(await m.dibs(['reap'])).shutdown, []);
  assert.deepEqual(m.tools.booted(), [SE]);
  ageIdle(m.home, 31);
  assert.deepEqual(json(await m.dibs(['reap'])).shutdown, [{ resource: SE, ok: true }]);
  assert.deepEqual(m.tools.booted(), []);
});

test('a device whose owner died keeps running until its idle time is over, then the next take or doctor reaps it', async () => {
  const m = processMachine('limits: {idle_minutes: 10}\n');
  const home = m.home;
  const owner = doomedWorktree(home);
  expectExit(await m.dibs(['take', SE, '--boot', '--checkout', owner.path]), 0);
  owner.remove();
  const l = json(await m.dibs(['list']));
  assert.deepEqual(l.leases, []); // swept
  assert.deepEqual(m.tools.booted(), [SE]);
  ageIdle(home, 11);
  const d = await m.dibs(['doctor']);
  expectExit(d, 0); // not a booted-without-lease finding: dibs booted it
  assert.deepEqual(m.tools.booted(), []);
});

// Source: a device its owner held, pinned in inventory.yaml and taken again under the new name was recorded under a name its lease does
// not have. give left it running, --keep-booted started no idle time, and env lost the serial of an emulator.
for (const [when, first] of [['after its boot', ['--boot']], ['before its boot', []]] as const) {
  const pinned = async (id: string, name: string) => {
    const m = processMachine();
    expectExit(await m.dibs(['take', id, ...first, '--run', 'a']), 0);
    writeFileSync(join(m.home, 'inventory.yaml'), withBudget(`pin: {${name}: ${id}}\nlimits: {idle_minutes: 30}\n`));
    const again = await m.dibs(['take', name, '--boot', '--run', 'a']);
    expectExit(again, 0);
    assert.deepEqual(json(again).leases.map((l: { resource: string }) => l.resource), [id]); // the lease it already had
    return m;
  };

  test(`an emulator pinned while it is held, ${when}, and taken again by its new name keeps its serial in env, and give ends it`, async () => {
    const m = await pinned('Pixel_10', 'warm-emu');
    assert.equal(calls(m, /^emulator -avd/).length, 1);
    assert.match((await m.dibs(['env', '--run', 'a', '--format', 'sh'])).stdout, /export DIBS_SERIAL_WARM_EMU='emulator-5554'/);
    const g = await m.dibs(['give', '--run', 'a']);
    expectExit(g, 0);
    assert.deepEqual(json(g).shutdown, [{ resource: 'Pixel_10', ok: true }]);
    assert.deepEqual(m.tools.emus(), {});
  });

  test(`a simulator pinned while it is held, ${when}, and taken again by its new name is idle from give --keep-booted on, and reap ends it after the idle time`, async () => {
    const m = await pinned(SE, 'warm-sim');
    expectExit(await m.dibs(['give', '--run', 'a', '--keep-booted']), 0);
    assert.deepEqual(json(await m.dibs(['reap'])).shutdown, []);
    assert.deepEqual(m.tools.booted(), [SE]);
    assert.notEqual(idleSince(m.home), null);
    ageIdle(m.home, 31);
    assert.deepEqual(json(await m.dibs(['reap'])).shutdown, [{ resource: SE, ok: true }]);
    assert.deepEqual(m.tools.booted(), []);
  });
}

test('a leased device is never reaped, however old the row is', async () => {
  const m = machine('limits: {idle_minutes: 1}\n');
  expectExit(await m.dibs(['take', SE, '--boot', '--run', 'a']), 0);
  ageIdle(m.home, 600);
  expectExit(await m.dibs(['reap']), 0);
  assert.deepEqual(m.tools.booted(), [SE]);
});

test('limits.idle_minutes 0 never shuts a device down', async () => {
  const m = machine('limits: {idle_minutes: 0}\n');
  expectExit(await m.dibs(['take', SE, '--boot', '--run', 'a']), 0);
  expectExit(await m.dibs(['give', '--run', 'a', '--keep-booted']), 0);
  ageIdle(m.home, 100000);
  expectExit(await m.dibs(['reap']), 0);
  assert.deepEqual(m.tools.booted(), [SE]);
});

test('reap starts the idle time of a device whose worktree is gone, then shuts it down once the time is over', async () => {
  const m = machine('limits: {idle_minutes: 10}\n');
  const owner = doomedWorktree(m.home);
  expectExit(await m.dibs(['take', SE, '--boot', '--checkout', owner.path]), 0);
  owner.remove();
  assert.equal(idleSince(m.home), null); // the owner is dead but nothing has swept yet
  expectExit(await m.dibs(['reap']), 0);
  assert.notEqual(idleSince(m.home), null);
  assert.deepEqual(m.tools.booted(), [SE]);
  ageIdle(m.home, 11);
  assert.deepEqual(json(await m.dibs(['reap'])).shutdown, [{ resource: SE, ok: true }]);
});

test('a shutdown that fails is retried by the next reap with no idle time left to wait', async () => {
  const m = processMachine('limits: {idle_minutes: 0}\n');
  expectExit(await m.dibs(['take', SE, '--boot', '--run', 'a']), 0);
  writeFileSync(join(m.tools.bin, 'xcrun.real'), readFileSync(join(m.tools.bin, 'xcrun')));
  writeFileSync(join(m.tools.bin, 'xcrun'), '#!/bin/sh\ncase "$*" in *shutdown*) echo broken >&2; exit 1 ;; esac\nexec "$(dirname "$0")/xcrun.real" "$@"\n', { mode: 0o755 });
  const g = await m.dibs(['give', '--run', 'a']);
  expectExit(g, 8);
  assert.deepEqual(m.tools.booted(), [SE]);
  writeFileSync(join(m.tools.bin, 'xcrun'), readFileSync(join(m.tools.bin, 'xcrun.real')), { mode: 0o755 });
  assert.deepEqual(json(await m.dibs(['reap'])).shutdown, [{ resource: SE, ok: true }]);
  assert.deepEqual(m.tools.booted(), []);
});

const STALE = '9198A12E-EE8D-4932-9EB8-71111D35855B';
// The recorded list has the Unusable entry on the same image file as the Ready runtime. This variant moves it to an image of its own.
const ownImage = () => {
  const j = JSON.parse(fixture('simctl-runtime-list.json'));
  j[STALE].path = '/System/Library/AssetsV2/other.asset/AssetData';
  j[STALE].mountPath = '/private/var/run/other-mount';
  return j;
};
const unavailableSE = (s: any) => {
  const d = s.devices['com.apple.CoreSimulator.SimRuntime.iOS-27-3'].find((x: { udid: string }) => x.udid === SE);
  d.isAvailable = false;
  d.availabilityError = 'runtime profile not found';
};

test('doctor reports unavailable simulators and an unusable runtime image on an image of its own, and deletes nothing without a flag', async () => {
  const m = processMachine('', { runtimes: ownImage(), simctl: unavailableSE });
  const r = await m.dibs(['doctor']);
  expectExit(r, 10);
  const kinds = json(r).findings.map((f: { kind: string; resource: string }) => `${f.kind} ${f.resource}`);
  assert.deepEqual(kinds, [`unavailable-simulator ${SE}`, `stale-runtime-volume ${STALE}`]);
  assert.match(json(r).findings[1].message, /8\.9 GB/);
  assert.equal(calls(m, /simctl (delete|runtime delete)/).length, 0);
});

test('an Unusable runtime entry on the image of a Ready runtime (the recorded list of this Mac) is not reported or deleted', async () => {
  const m = processMachine('', { runtimes: JSON.parse(fixture('simctl-runtime-list.json')) });
  expectExit(await m.dibs(['doctor', '--delete-stale-runtimes']), 0);
  assert.equal(calls(m, /runtime delete/).length, 0);
});

test('doctor --delete-unavailable and --delete-stale-runtimes delete only what their flag names', async () => {
  const opts = { runtimes: ownImage(), simctl: unavailableSE };
  const a = processMachine('', opts);
  const ra = await a.dibs(['doctor', '--delete-unavailable']);
  expectExit(ra, 10); // the runtime image is still reported
  assert.deepEqual(calls(a, /simctl (delete|runtime delete)/), [`xcrun simctl delete ${SE}`]);
  assert.deepEqual(json(ra).deleted, [{ kind: 'unavailable-simulator', id: SE }]);
  const b = processMachine('', opts);
  expectExit(await b.dibs(['doctor', '--delete-stale-runtimes']), 10);
  assert.deepEqual(calls(b, /simctl (delete|runtime delete)/), [`xcrun simctl runtime delete ${STALE}`]);
  const both = processMachine('', opts);
  expectExit(await both.dibs(['doctor', '--delete-unavailable', '--delete-stale-runtimes']), 0);
});

// Source: audit of 2026-12-26, "when one delete fails, the report hides what was deleted and the rest is not tried".
test('doctor goes on after a delete that fails, lists what is gone and reports what is left with the error', async () => {
  const PAD = '50A1EA9F-EFD4-4E30-93F4-8450964E97D8';
  const unavailable = [SE, PRO_MAX, PAD];
  const m = processMachine('', {
    runtimes: ownImage(),
    simctl: (s) => {
      for (const d of (Object.values(s.devices) as any[]).flat()) if (unavailable.includes(d.udid)) d.isAvailable = false;
    },
  });
  m.tools.set('fail-delete.txt', PRO_MAX);
  const r = await m.dibs(['doctor', '--delete-unavailable', '--delete-stale-runtimes']);
  expectExit(r, 10);
  assert.deepEqual(calls(m, /simctl (delete|runtime delete)/).sort(), [...unavailable.map((u) => `xcrun simctl delete ${u}`), `xcrun simctl runtime delete ${STALE}`].sort());
  const { deleted, findings } = json(r);
  assert.deepEqual(deleted.map((d: { kind: string; id: string }) => `${d.kind} ${d.id}`).sort(), [`stale-runtime-volume ${STALE}`, `unavailable-simulator ${SE}`, `unavailable-simulator ${PAD}`].sort());
  assert.deepEqual(findings.map((f: { kind: string; resource: string }) => `${f.kind} ${f.resource}`), [`unavailable-simulator ${PRO_MAX}`]);
  assert.match(findings[0].message, /“data” couldn’t be moved/);

  const none = processMachine('', { simctl: unavailableSE });
  none.tools.set('fail-delete.txt', SE);
  assert.deepEqual(json(await none.dibs(['doctor', '--delete-unavailable'])).deleted, []);
});

test('doctor on a Mac with no Xcode still answers about leases', async () => {
  const m = processMachine();
  writeFileSync(join(m.tools.bin, 'xcrun'), '#!/bin/sh\necho "xcrun: error: unable to find utility" >&2; exit 72\n');
  const r = await m.dibs(['doctor']);
  assert.equal(json(r).findings.some((f: { kind: string }) => f.kind === 'stale-runtime-volume'), false);
});

// The recorded list, with the one field simctl sets for a runtime it cannot delete.
test('an unusable runtime that simctl marks as not deletable is not reported, so no flag deletes it', () => {
  const reported = (deletable: boolean) => {
    const runtimes = ownImage();
    runtimes[STALE].deletable = deletable;
    return simulatorHygiene((args) => JSON.stringify(args[0] === 'runtime' ? runtimes : { devices: {} })).map((r) => r.finding.resource);
  };
  assert.deepEqual(reported(false), []);
  assert.deepEqual(reported(true), [STALE]);
});

// An emulator that adb leaves out of an answer while it runs: its console and adb ports stay taken. Its record is older than any boot.
const missed = (m: Booting, minutes = 11) => {
  const listed = readFileSync(join(m.tools.state, 'emus.json'), 'utf8');
  m.tools.set('listening.txt', '5554\n5555\n');
  m.tools.set('emus.json', '{}');
  const db = openRegistry(m.home);
  db.prepare('UPDATE booted SET booted_at = ?').run(new Date(Date.now() - minutes * 60_000).toISOString());
  db.close();
  return () => {
    m.tools.set('emus.json', listed);
    m.tools.set('listening.txt');
  };
};

// Source: README, give shuts down what dibs booted. One `adb devices` answer without a running emulator deleted its record, and it ran for good.
test('a take that misses a leased emulator in adb keeps its record: env keeps the serial, no second one starts, and give ends it', async () => {
  const m = processMachine();
  expectExit(await m.dibs(['take', 'Pixel_10', '--boot', '--run', 'a']), 0);
  const back = missed(m);
  expectExit(await m.dibs(['take', 'Medium_Tablet', '--run', 'b']), 0);
  expectExit(await m.dibs(['take', 'Pixel_10', '--boot', '--run', 'a']), 0);
  assert.equal(calls(m, /^emulator -avd/).length, 1);
  back();
  assert.match((await m.dibs(['env', '--run', 'a', '--format', 'sh'])).stdout, /export DIBS_SERIAL_PIXEL_10='emulator-5554'/);
  assert.deepEqual(json(await m.dibs(['give', '--run', 'a'])).shutdown, [{ resource: 'Pixel_10', ok: true }]);
  assert.deepEqual(m.tools.emus(), {});
});

test('a reap that misses an idle emulator in adb keeps its record, and a later take gets the emulator', async () => {
  const m = machine();
  expectExit(await m.dibs(['take', 'Pixel_10', '--boot', '--run', 'a']), 0);
  expectExit(await m.dibs(['give', '--run', 'a', '--keep-booted']), 0);
  const back = missed(m);
  expectExit(await m.dibs(['reap']), 0);
  back();
  expectExit(await m.dibs(['take', 'Pixel_10', '--run', 'c']), 0); // without a record it is booted without a lease, exit 6
});

// A registry write that fails at the second step stands for dibs being killed, or the registry locked, between the two.
const failIdleWrite = "CREATE TRIGGER fail_idle BEFORE UPDATE ON booted BEGIN SELECT RAISE(ABORT, 'the registry failed'); END";
for (const call of ['give', 'run'] as const) {
  // Source: a give that stopped between freeing the lease and starting the idle time left a device that nothing ever shut down.
  test(`the end of a ${call} frees the lease and starts the idle time of its device together or not at all`, async () => {
    const m = processMachine();
    const break_ = `new (require('node:sqlite').DatabaseSync)(${JSON.stringify(join(m.home, 'leases.db'))}).exec(${JSON.stringify(failIdleWrite)})`;
    if (call === 'give') {
      expectExit(await m.dibs(['take', SE, '--boot', '--run', 'a']), 0);
      const db = openRegistry(m.home);
      db.exec(failIdleWrite);
      db.close();
      expectExit(await m.dibs(['give', '--run', 'a', '--keep-booted']), 1);
    } else {
      expectExit(await m.dibs(['run', '--take', SE, '--boot', '--keep-booted', '--run', 'a', '--', process.execPath, '--disable-warning=ExperimentalWarning', '-e', break_]), 1);
    }
    assert.deepEqual(await holders(m), [`${SE} a`]);
  });
}

// Source: README, idle devices are shut down after limits.idle_minutes. One failing Android probe stopped that for simulators too.
test('reap shuts down an idle simulator although adb does not answer, and still exits 8', async () => {
  const m = machine('limits: {idle_minutes: 10}\n');
  expectExit(await m.dibs(['take', 'Pixel_10', '--boot', '--run', 'e']), 0);
  expectExit(await m.dibs(['take', SE, '--boot', '--run', 'a']), 0);
  expectExit(await m.dibs(['give', '--run', 'a', '--keep-booted']), 0);
  ageIdle(m.home, 11);
  m.tools.set('fail-adb.txt');
  const r = await m.dibs(['reap']);
  expectExit(r, 8);
  assert.equal(errorJson(r).detail.tool, 'adb');
  assert.deepEqual(m.tools.booted(), []);
});

// Source: the same missed answer, for a record past limits.boot_timeout_sec but not yet old enough to be dropped.
test('a take --boot that misses in adb an emulator booted two minutes ago does not start a second one', async () => {
  const m = machine('limits: {boot_timeout_sec: 60}\n');
  expectExit(await m.dibs(['take', 'Pixel_10', '--boot', '--run', 'a']), 0);
  missed(m, 2);
  expectExit(await m.dibs(['take', 'Pixel_10', '--boot', '--run', 'a']), 0);
  assert.equal(calls(m, /^emulator -avd/).length, 1);
});
