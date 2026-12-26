// Intent: `take --boot` boots what it leases and answers when it is ready,
// `give` shuts down only what dibs booted, idle devices are shut down after limits.idle_minutes, a boot past the cap or the
// memory budget is refused, and `run` holds leases for the life of its command and kills the command's process group.
// The tools are stateful stand-ins (stubLifecycle): no test boots a real simulator or emulator.
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { openRegistry } from '../src/registry.ts';
import { cli, doomedWorktree, errorJson, expectExit, json, scratch, stubLifecycle, until } from './helpers.ts';

const fixture = (name: string) => readFileSync(fileURLToPath(new URL(`./fixtures/${name}`, import.meta.url)), 'utf8');
const SE = '7DFC7024-088F-46B6-80D2-15216D206FA6';
const PRO_MAX = '0F2816C9-13A9-4464-8CA0-C37A1E18013B';

// The default memory budget is half of the machine's memory, which is 3.5 GB on a 7 GB CI runner and would refuse the
// boots these tests expect; every machine here gets a fixed budget unless the test sets its own.
const BUDGET = 'memory_budget_gb: 18';
function withBudget(inventory: string): string {
  if (/memory_budget_gb/.test(inventory)) return inventory;
  return /^limits: \{/m.test(inventory) ? inventory.replace(/^limits: \{/m, `limits: {${BUDGET}, `) : `${inventory}limits: {${BUDGET}}\n`;
}

function machine(inventory = '', o: { aqua?: boolean; runtimes?: unknown; simctl?: (s: any) => void } = {}) {
  const home = scratch();
  writeFileSync(join(home, 'inventory.yaml'), withBudget(inventory));
  for (const n of ['Pixel_10', 'Medium_Tablet']) {
    mkdirSync(join(home, 'avd', `${n}.avd`), { recursive: true });
    writeFileSync(join(home, 'avd', `${n}.avd`, 'config.ini'), fixture(`avd/${n}.config.ini`));
  }
  const simctl = JSON.parse(fixture('simctl-list.json'));
  o.simctl?.(simctl);
  const tools = stubLifecycle({
    simctl,
    capabilities: JSON.parse(fixture('capabilities.json')),
    xctrace: fixture('xctrace-devices.txt'),
    avds: ['Pixel_10', 'Medium_Tablet'],
    aqua: o.aqua,
    runtimes: o.runtimes,
  });
  const dibs = (args: string[], env: Record<string, string> = {}) => cli(home, args, { env: { ...tools.env, ANDROID_AVD_HOME: join(home, 'avd'), ...env } });
  return { home, tools, dibs };
}
const calls = (m: ReturnType<typeof machine>, re: RegExp) => m.tools.callLog().split('\n').filter((l) => re.test(l));
const holders = async (m: ReturnType<typeof machine>) => json(await m.dibs(['list'])).leases.map((l: { resource: string; owner_id: string }) => `${l.resource} ${l.owner_id}`).sort();

test('take --boot boots a shut-down simulator with simctl boot then bootstatus -b, and give shuts it down again', async () => {
  const m = machine();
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
  const m = machine('', { aqua: true });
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

test('an emulator whose serial answers with another AVD name fails the take with exit 13, leaves no lease and is not killed by serial', async () => {
  const m = machine();
  m.tools.set('name-of-emulator-5554.txt', 'Someone_Elses_AVD');
  const r = await m.dibs(['take', 'Pixel_10', '--boot', '--run', 'a']);
  expectExit(r, 13);
  assert.equal(errorJson(r).error, 'boot-failed');
  assert.deepEqual(json(await m.dibs(['list'])).leases, []);
  assert.equal(calls(m, /emu kill/).length, 0); // the serial is not ours to kill: the name no longer matches
});

test('a simulator that fails to boot fails the take with exit 13 and gives back every lease of that call', async () => {
  const m = machine();
  m.tools.set('fail-boot.txt');
  const r = await m.dibs(['take', 'port', 'ios:iphone', '--boot', '--run', 'a']);
  expectExit(r, 13);
  assert.deepEqual(json(await m.dibs(['list'])).leases, []);
});

test('an emulator that exits before it boots fails with exit 13 and keeps nothing', async () => {
  const m = machine();
  m.tools.set('fail-emulator.txt');
  expectExit(await m.dibs(['take', 'Pixel_10', '--boot', '--run', 'a']), 13);
  assert.deepEqual(json(await m.dibs(['list'])).leases, []);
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
  expectExit(await machine().dibs(['take', SE, '--headless', '--run', 'a']), 1);
});

// The idle time is read from the registry the CLI keeps; the test moves idle_since into the past instead of waiting.
const ageIdle = (home: string, minutes: number) => {
  const db = openRegistry(home);
  db.prepare('UPDATE booted SET idle_since = ?').run(new Date(Date.now() - minutes * 60_000).toISOString());
  db.close();
};
const idleSince = (home: string) => {
  const db = openRegistry(home);
  const row = db.prepare('SELECT idle_since FROM booted').get() as { idle_since: string | null };
  db.close();
  return row.idle_since;
};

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
  const m = machine('limits: {idle_minutes: 10}\n');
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
    const m = machine();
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

test('run --take holds the lease and sets the device variables while the command runs, then gives and shuts down', async () => {
  const m = machine();
  const out = join(m.home, 'seen.txt');
  const r = await m.dibs(['run', '--take', 'ios:iphone', '--boot', '--run', 'a', '--', 'sh', '-c', `echo "$DIBS_DEVICE_${PRO_MAX.replace(/-/g, '_')}" > "${out}"`]);
  expectExit(r, 0);
  assert.equal(readFileSync(out, 'utf8').trim(), PRO_MAX);
  assert.deepEqual(json(await m.dibs(['list'])).leases, []);
  assert.deepEqual(m.tools.booted(), []);
  assert.deepEqual(calls(m, /simctl shutdown/), [`xcrun simctl shutdown ${PRO_MAX}`]);
});

test('run gives back only what it took, and the command exit code is its own', async () => {
  const m = machine();
  expectExit(await m.dibs(['take', 'port', '--run', 'a']), 0);
  expectExit(await m.dibs(['run', '--take', SE, '--run', 'a', '--', 'sh', '-c', 'exit 7']), 7);
  const held = json(await m.dibs(['list'])).leases.map((l: { resource: string }) => l.resource);
  assert.deepEqual(held, ['port:19000']);
});

test('run --take of a busy device fails with exit 2 before the command starts', async () => {
  const m = machine();
  expectExit(await m.dibs(['take', SE, '--run', 'b']), 0);
  const marker = join(m.home, 'ran.txt');
  expectExit(await m.dibs(['run', '--take', SE, '--run', 'a', '--', 'sh', '-c', `touch "${marker}"`]), 2);
  assert.equal(existsSync(marker), false);
});

// Source: a build tool left children behind that kept ports and devices busy after the run ended.
test('run kills the whole process group of its command when the command ends', async () => {
  const m = machine();
  const pidFile = join(m.home, 'child.pid');
  const r = await m.dibs(['run', '--take', 'port', '--run', 'a', '--', 'sh', '-c', `sleep 300 & echo $! > "${pidFile}"; exit 0`]);
  expectExit(r, 0);
  const pid = Number(readFileSync(pidFile, 'utf8'));
  assert.ok(pid > 1);
  let alive = true;
  for (let i = 0; i < 50 && alive; i++) {
    try {
      process.kill(pid, 0);
      await new Promise((res) => setTimeout(res, 100));
    } catch {
      alive = false;
    }
  }
  assert.equal(alive, false, 'the background child of the command is still running');
});

test('run needs a pool or a take', async () => {
  expectExit(await machine().dibs(['run', '--run', 'a', '--', 'true']), 1);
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
  const m = machine('', { runtimes: ownImage(), simctl: unavailableSE });
  const r = await m.dibs(['doctor']);
  expectExit(r, 10);
  const kinds = json(r).findings.map((f: { kind: string; resource: string }) => `${f.kind} ${f.resource}`);
  assert.deepEqual(kinds, [`unavailable-simulator ${SE}`, `stale-runtime-volume ${STALE}`]);
  assert.match(json(r).findings[1].message, /8\.9 GB/);
  assert.equal(calls(m, /simctl (delete|runtime delete)/).length, 0);
});

test('an Unusable runtime entry on the image of a Ready runtime (the recorded list of this Mac) is not reported or deleted', async () => {
  const m = machine('', { runtimes: JSON.parse(fixture('simctl-runtime-list.json')) });
  expectExit(await m.dibs(['doctor', '--delete-stale-runtimes']), 0);
  assert.equal(calls(m, /runtime delete/).length, 0);
});

test('doctor --delete-unavailable and --delete-stale-runtimes delete only what their flag names', async () => {
  const opts = { runtimes: ownImage(), simctl: unavailableSE };
  const a = machine('', opts);
  const ra = await a.dibs(['doctor', '--delete-unavailable']);
  expectExit(ra, 10); // the runtime image is still reported
  assert.deepEqual(calls(a, /simctl (delete|runtime delete)/), [`xcrun simctl delete ${SE}`]);
  assert.deepEqual(json(ra).deleted, [{ kind: 'unavailable-simulator', id: SE }]);
  const b = machine('', opts);
  expectExit(await b.dibs(['doctor', '--delete-stale-runtimes']), 10);
  assert.deepEqual(calls(b, /simctl (delete|runtime delete)/), [`xcrun simctl runtime delete ${STALE}`]);
  const both = machine('', opts);
  expectExit(await both.dibs(['doctor', '--delete-unavailable', '--delete-stale-runtimes']), 0);
});

// Source: audit of 2026-12-26, "when one delete fails, the report hides what was deleted and the rest is not tried".
test('doctor goes on after a delete that fails, lists what is gone and reports what is left with the error', async () => {
  const PAD = '50A1EA9F-EFD4-4E30-93F4-8450964E97D8';
  const unavailable = [SE, PRO_MAX, PAD];
  const m = machine('', {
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

  const none = machine('', { simctl: unavailableSE });
  none.tools.set('fail-delete.txt', SE);
  assert.deepEqual(json(await none.dibs(['doctor', '--delete-unavailable'])).deleted, []);
});

test('doctor on a Mac with no Xcode still answers about leases', async () => {
  const m = machine();
  writeFileSync(join(m.tools.bin, 'xcrun'), '#!/bin/sh\necho "xcrun: error: unable to find utility" >&2; exit 72\n');
  const r = await m.dibs(['doctor']);
  assert.equal(json(r).findings.some((f: { kind: string }) => f.kind === 'stale-runtime-volume'), false);
});

test('a failed boot under run exits 13, not 9: the teardown gives back only leases that are still held', async () => {
  const m = machine();
  m.tools.set('fail-boot.txt');
  const marker = join(m.home, 'ran.txt');
  const r = await m.dibs(['run', '--take', 'ios:iphone', '--boot', '--run', 'a', '--', 'sh', '-c', `touch "${marker}"`]);
  expectExit(r, 13);
  assert.equal(existsSync(marker), false);
});

// A command line of this dibs for a shell that `dibs run` starts. Paths are single-quoted: a checkout path may contain spaces.
const inner = (m: ReturnType<typeof machine>) => {
  const q = (v: string) => `'${v.replace(/'/g, `'\\''`)}'`;
  return `DIBS_HOME=${q(m.home)} ${q(process.execPath)} --disable-warning=ExperimentalWarning ${q(fileURLToPath(new URL('../src/cli.ts', import.meta.url)))}`;
};

test('a command that gives its own lease keeps its exit code under run', async () => {
  const m = machine();
  // && makes the exit code 5 prove that the inner give ran.
  const r = await m.dibs(['run', '--take', 'port', '--run', 'a', '--', 'sh', '-c', `${inner(m)} give --run a >/dev/null && exit 5; exit 99`]);
  expectExit(r, 5);
});

// Source: the end of a run ends what its command gave back and took again, for a fresh start, and nothing else that its owner took since.
const AGAIN: Record<string, (dibs: string) => string> = {
  take: (dibs) => `${dibs} give --run a && ${dibs} take ${SE} --boot --run a`,
  adopt: (dibs) => `${dibs} give --keep-booted --run a && ${dibs} adopt ${SE} --run a`,
  'a take inside a nested run': (dibs) => `${dibs} give --run a && ${dibs} run --take port --run a -- env ${dibs} take ${SE} --boot --run a`,
};
for (const [how, command] of Object.entries(AGAIN)) {
  test(`the end of run gives back and shuts down a device its command gave back and leased again by ${how}`, async () => {
    const m = machine();
    expectExit(await m.dibs(['run', '--take', SE, '--boot', '--run', 'a', '--', 'sh', '-c', command(inner(m))]), 0);
    assert.deepEqual(await holders(m), []);
    assert.deepEqual(m.tools.booted(), []);
  });
}

// Source of the case without a give: "the normal end of a dibs run does not take back a lease that another call of the same owner was answered with".
for (const [how, before] of [['took', []], ['gave back and took again', [['give', '--run', 'a']]]] as const) {
  test(`the end of run leaves a device its owner ${how} in another shell while the command ran`, async () => {
    const m = machine();
    const [runs, end] = [join(m.home, 'runs'), join(m.home, 'end')];
    const run = m.dibs(['run', '--take', SE, '--boot', '--run', 'a', '--', 'sh', '-c', `touch "${runs}"; until [ -e "${end}" ]; do sleep 0.05; done`]);
    try {
      await until('the command runs', () => existsSync(runs));
      for (const args of before) expectExit(await m.dibs([...args]), 0);
      expectExit(await m.dibs(['take', SE, '--boot', '--run', 'a']), 0);
    } finally {
      writeFileSync(end, '');
    }
    expectExit(await run, 0);
    assert.deepEqual(await holders(m), [`${SE} a`]);
    assert.deepEqual(m.tools.booted(), [SE]);
  });
}

test('a failed boot ends the emulator process dibs started, not only a serial adb lists', async () => {
  const m = machine();
  m.tools.set('name-of-emulator-5554.txt', 'Someone_Elses_AVD');
  expectExit(await m.dibs(['take', 'Pixel_10', '--boot', '--run', 'a']), 13);
  const pid = Number(readFileSync(join(m.tools.state, 'pid-emulator-5554.txt'), 'utf8'));
  let alive = true;
  for (let i = 0; i < 50 && alive; i++) {
    try {
      process.kill(pid, 0);
      await new Promise((res) => setTimeout(res, 100));
    } catch {
      alive = false;
    }
  }
  assert.equal(alive, false, 'the stand-in emulator keeps running');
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

// Source: review of the emulator restart; a warm simulator leased together with an emulator that did not boot ran on for good.
for (const [call, args] of [
  ['take', ['take', SE, 'Pixel_10', '--boot', '--run', 'b']],
  ['run', ['run', '--take', SE, '--take', 'Pixel_10', '--boot', '--run', 'b', '--', 'true']],
] as const) {
  test(`a ${call} --boot that fails starts the idle time of a device it leased that was already running, and reap ends the device after it`, async () => {
    const m = machine('limits: {idle_minutes: 10}\n');
    expectExit(await m.dibs(['take', SE, '--boot', '--run', 'a']), 0);
    expectExit(await m.dibs(['give', '--run', 'a', '--keep-booted']), 0);
    m.tools.set('fail-emulator.txt');
    expectExit(await m.dibs([...args]), 13);
    assert.notEqual(idleSince(m.home), null);
    assert.deepEqual(json(await m.dibs(['reap'])).shutdown, []);
    assert.deepEqual(m.tools.booted(), [SE]);
    ageIdle(m.home, 11);
    assert.deepEqual(json(await m.dibs(['reap'])).shutdown, [{ resource: SE, ok: true }]);
  });
}

// Source: the lease of an emulator that was ready went back as soon as adb had answered the kill, and a take in that time could not start
// the emulator again: its process still ran.
for (const [call, args] of [
  ['take', ['take', 'Pixel_10', SE, '--boot', '--run', 'a']],
  ['run', ['run', '--take', 'Pixel_10', '--take', SE, '--boot', '--run', 'a', '--', 'true']],
] as const) {
  test(`a ${call} --boot whose second device fails keeps the lease of the emulator that was ready until that emulator has ended`, async () => {
    const m = machine();
    m.tools.set('fail-boot.txt');
    m.tools.set('slow-exit.txt', '2000');
    const failed = m.dibs([...args]);
    await until('the emulator is told to end', () => calls(m, /emu kill/).length > 0);
    const pid = Number(readFileSync(join(m.tools.state, 'pid-emulator-5554.txt'), 'utf8'));
    const lease = openRegistry(m.home).prepare("SELECT 1 FROM leases WHERE resource = 'Pixel_10'");
    await until('the lease is gone', () => !lease.get());
    assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' });
    expectExit(await failed, 13);
  });
}

// Source: review of that fix; dibs may end only what it booted, and the failed take had only recorded this simulator.
test('a simulator a failed take --boot never started, and that someone booted by hand since, is not reaped', async () => {
  const m = machine('limits: {idle_minutes: 0.0001}\n');
  m.tools.set('fail-emulator.txt');
  expectExit(await m.dibs(['take', 'Pixel_10', SE, '--boot', '--run', 'a']), 13);
  assert.deepEqual(calls(m, /simctl boot /), []);
  m.tools.set('ios-booted.txt', SE);
  assert.deepEqual(json(await m.dibs(['reap'])).shutdown, []);
  assert.deepEqual(m.tools.booted(), [SE]);
});

// Source: the same rule, found in review for a simulator that still has the record of an earlier boot.
test('a simulator dibs booted earlier, shut down by hand and then only recorded by a failed take --boot, is not reaped once someone boots it by hand', async () => {
  const m = machine('limits: {idle_minutes: 10}\n');
  expectExit(await m.dibs(['take', SE, '--boot', '--run', 'a']), 0);
  expectExit(await m.dibs(['give', '--run', 'a', '--keep-booted']), 0);
  m.tools.set('ios-booted.txt', '');
  m.tools.set('fail-emulator.txt');
  expectExit(await m.dibs(['take', 'Pixel_10', SE, '--boot', '--run', 'b']), 13);
  assert.equal(calls(m, /simctl boot /).length, 1);
  m.tools.set('ios-booted.txt', SE);
  writeFileSync(join(m.home, 'inventory.yaml'), withBudget('limits: {idle_minutes: 0.0001}\n')); // any idle time is over now
  assert.deepEqual(json(await m.dibs(['reap'])).shutdown, []);
  assert.deepEqual(m.tools.booted(), [SE]);
  ageIdle(m.home, 11); // a record left with neither a lease nor an idle time would have got one from that reap
  assert.deepEqual(json(await m.dibs(['reap'])).shutdown, []);
  assert.deepEqual(m.tools.booted(), [SE]);
});

test('a shutdown that fails is retried by the next reap with no idle time left to wait', async () => {
  const m = machine('limits: {idle_minutes: 0}\n');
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

test('a retried take --boot of a held emulator that is still booting does not start a second emulator', async () => {
  const m = machine('limits: {boot_timeout_sec: 10}\n');
  expectExit(await m.dibs(['take', 'Pixel_10', '--boot', '--run', 'a']), 0);
  m.tools.set('emus.json', '{}'); // adb does not list it again: as if it were still starting
  const second = await m.dibs(['take', 'Pixel_10', '--boot', '--run', 'a']);
  assert.equal(calls(m, /^emulator -avd/).length, 1);
  expectExit(second, 13); // the stand-in emulator never registers again: the wait ends in a boot failure, not a second process
});

// Source: a take of a simulator and an emulator failed on the simulator; the next take of the emulator started nothing, waited the whole
// boot timeout and exited 13, because the failed one had recorded that boot.
test('after a take --boot fails on its first device, the next take --boot of the device it never started boots that device', async () => {
  const m = machine('limits: {boot_timeout_sec: 10}\n');
  m.tools.set('fail-boot.txt');
  expectExit(await m.dibs(['take', SE, 'Pixel_10', '--boot', '--run', 'a']), 13);
  assert.deepEqual(calls(m, /^emulator -avd/), []);
  const b = await m.dibs(['take', 'Pixel_10', '--boot', '--run', 'b']);
  expectExit(b, 0);
  assert.deepEqual(json(b).booted, [{ resource: 'Pixel_10', platform: 'android', serial: 'emulator-5554' }]);
  assert.deepEqual(m.tools.emus(), { 'emulator-5554': 'Pixel_10' });
});

// Source: the same failure, when the next take is of the same owner and comes while the first still boots its first device.
test('a take --boot of a device another call of its holder has not started yet boots it, and keeps it when that call fails', async () => {
  const m = machine('limits: {boot_timeout_sec: 30}\n');
  m.tools.set('still-booting.txt');
  const first = m.dibs(['run', '--take', 'Medium_Tablet', '--take', 'Pixel_10', '--boot', '--run', 'b', '--', 'true']);
  await until('the first call boots the tablet', () => m.tools.emus()['emulator-5554'] === 'Medium_Tablet');
  const second = m.dibs(['take', 'Pixel_10', '--boot', '--run', 'b']);
  await until('the second call starts the phone', () => calls(m, /^emulator -avd Pixel_10/).length === 1);
  m.tools.set('name-of-emulator-5554.txt', 'Someone_Elses_AVD'); // the first call fails on the tablet
  rmSync(join(m.tools.state, 'still-booting.txt'));
  expectExit(await first, 13);
  expectExit(await second, 0);
  assert.equal(calls(m, /^emulator -avd Pixel_10/).length, 1);
  assert.ok(Object.values(m.tools.emus()).includes('Pixel_10'));
  assert.deepEqual(json(await m.dibs(['list'])).leases.map((l: { resource: string }) => l.resource), ['Pixel_10']);
});

// Source: review of the same change; the failing call looked for boots of other calls before it gave its leases back, and missed a take
// that was still probing under the write lock.
test('a call that is still probing when another call of its holder fails keeps its lease and boots its device', async () => {
  const m = machine();
  const probes = () => calls(m, /simctl list devices -j/).length;
  m.tools.set('fail-boot.txt');
  m.tools.set('hold.txt', 'simctl boot');
  const first = m.dibs(['take', SE, 'Pixel_10', '--boot', '--run', 'b']);
  await until('the first call boots the simulator', () => calls(m, /simctl boot /).length === 1);
  const before = probes();
  m.tools.set('hold.txt', 'simctl boot\nsimctl list devices -j');
  // A dibs run, because a plain take probes for idle devices once before it takes the lock. Its command ends after 30 s at the latest.
  const go = join(m.home, 'go.txt');
  const command = ['/bin/sh', '-c', 'i=0; while [ ! -e "$1" ] && [ $i -lt 300 ]; do sleep 0.1; i=$((i+1)); done', 'sh', go];
  const second = m.dibs(['run', '--take', 'Pixel_10', '--boot', '--run', 'b', '--', ...command]);
  await until('the second call probes under the write lock', () => probes() === before + 1);
  m.tools.set('hold.txt', 'simctl list devices -j');
  // The first call has failed and now waits for the lock. No tool call shows when, so a machine slower than this passes without testing the order.
  await new Promise((res) => setTimeout(res, 1000));
  m.tools.set('hold.txt');
  expectExit(await first, 13);
  await until('the second call has booted the phone', () => Object.values(m.tools.emus()).includes('Pixel_10'));
  assert.deepEqual(json(await m.dibs(['list'])).leases.map((l: { resource: string }) => l.resource), ['Pixel_10']);
  writeFileSync(go, '');
  expectExit(await second, 0);
});

// Source: the same review; the record of an emulator that could not be ended kept the lease with a boot nobody runs any more.
test('a take --boot that fails gives back the lease of a device another call of its holder failed to boot and could not end', async () => {
  const m = machine('limits: {boot_timeout_sec: 30}\n');
  m.tools.set('still-booting.txt');
  const first = m.dibs(['take', 'Medium_Tablet', 'Pixel_10', '--boot', '--run', 'b']);
  await until('the first call boots the tablet', () => m.tools.emus()['emulator-5554'] === 'Medium_Tablet');
  const second = m.dibs(['take', 'Pixel_10', '--boot', '--run', 'b']);
  const phone = () => Object.entries(m.tools.emus()).find(([, avd]) => avd === 'Pixel_10')?.[0];
  await until('the second call boots the phone', () => !!phone());
  const serial = phone()!;
  // The phone's process dies and its serial answers with another AVD, so the boot fails and dibs does not kill what has the serial.
  m.tools.set(`name-of-${serial}.txt`, 'Someone_Elses_AVD');
  process.kill(Number(readFileSync(join(m.tools.state, `pid-${serial}.txt`), 'utf8')), 'SIGKILL');
  expectExit(await second, 13);
  m.tools.set('name-of-emulator-5554.txt', 'Someone_Elses_AVD');
  rmSync(join(m.tools.state, 'still-booting.txt'));
  expectExit(await first, 13);
  assert.deepEqual(json(await m.dibs(['list'])).leases, []);
});

const emulatorSteps = (m: ReturnType<typeof machine>) => calls(m, /^emulator -avd|emu kill/).map((l) => (l.startsWith('emulator') ? 'start' : 'kill'));
const leftRunning = async (m: ReturnType<typeof machine>) => {
  expectExit(await m.dibs(['take', 'Pixel_10', '--boot', '--run', 'a']), 0);
  expectExit(await m.dibs(['give', '--run', 'a', '--keep-booted']), 0);
};

// Source: with a real emulator the lease went back 1.3 s before the emulator had ended, and a stand-in that ended more slowly lost the
// next take its boot.
for (const [what, end] of [
  ['give', ['give', '--run', 'a']],
  ['end of dibs run', ['run', '--take', 'Pixel_10', '--boot', '--run', 'a', '--', 'true']],
  ['reap', ['reap']],
] as const) {
  test(`the lease of an emulator goes back only once the emulator has ended after the ${what}, and a take --boot right then boots it again`, async () => {
    const m = machine('limits: {idle_minutes: 30}\n');
    m.tools.set('slow-exit.txt', '1500');
    m.tools.set('slow-end.txt', '1800'); // a real one also leaves the list of adb a little after its process has ended
    if (end[0] !== 'run') expectExit(await m.dibs(['take', 'Pixel_10', '--boot', '--run', 'a']), 0);
    if (end[0] === 'reap') {
      expectExit(await m.dibs(['give', '--run', 'a', '--keep-booted']), 0);
      ageIdle(m.home, 31);
    }
    const ending = m.dibs([...end]);
    await until('the emulator is told to end', () => emulatorSteps(m).includes('kill'));
    const pid = Number(readFileSync(join(m.tools.state, 'pid-emulator-5554.txt'), 'utf8'));
    const lease = openRegistry(m.home).prepare("SELECT 1 FROM leases WHERE resource = 'Pixel_10'");
    await until('the lease is gone', () => !lease.get());
    assert.ok(existsSync(join(m.tools.state, `ended-${pid}.txt`)));
    const b = await m.dibs(['take', 'Pixel_10', '--boot', '--run', 'b']);
    expectExit(b, 0);
    assert.deepEqual(json(b).booted, [{ resource: 'Pixel_10', platform: 'android', serial: 'emulator-5554' }]);
    assert.deepEqual(emulatorSteps(m), ['start', 'kill', 'start']);
    expectExit(await ending, 0);
  });
}

// Source: takes during the give of a real emulator and of a real simulator exited 6, as if someone else used the device.
for (const [what, id, end] of [
  ['give of an emulator', 'Pixel_10', ['give', '--run', 'a']],
  ['give of a simulator', SE, ['give', '--run', 'a']],
  ['reap of an idle simulator', SE, ['reap']],
] as const) {
  test(`a device stays busy until the ${what} has shut it down, and a waiting take --boot boots it then`, async (t) => {
    const m = machine('limits: {idle_minutes: 30}\n');
    expectExit(await m.dibs(['take', id, '--boot', '--run', 'a']), 0);
    if (end[0] === 'reap') {
      expectExit(await m.dibs(['give', '--run', 'a', '--keep-booted']), 0);
      ageIdle(m.home, 31);
    }
    m.tools.set('hold-shutdown.txt');
    const release = () => rmSync(join(m.tools.state, 'hold-shutdown.txt'), { force: true });
    t.after(release);
    const ending = m.dibs([...end]);
    await until('the shutdown began', () => calls(m, /simctl shutdown|emu kill/).length === 1);
    const waiting = m.dibs(['take', id, '--boot', '--wait', '30', '--run', 'b']);
    const plain = await m.dibs(['take', id, '--boot', '--run', 'c']);
    expectExit(plain, 2);
    assert.equal(errorJson(plain).detail[0].note, 'dibs is shutting it down');
    release();
    expectExit(await ending, 0);
    const b = await waiting;
    expectExit(b, 0);
    assert.deepEqual(json(b).booted.map((d: { resource: string }) => d.resource), [id]);
    assert.equal(calls(m, /simctl boot |^emulator -avd/).length, 2);
    assert.deepEqual(json(await m.dibs(['list'])).leases.map((l: { resource: string; owner_id: string }) => [l.resource, l.owner_id]), [[id, 'b']]);
  });
}

// Source: review of the lease dibs holds while it shuts a device down. Without a reap before each attempt these two callers wait for a
// boot nobody started, or for a lease nobody gives.
for (const [what, next] of [
  ['dibs run --take --boot', ['run', '--take', 'Pixel_10', '--boot', '--run', 'b', '--', 'true']],
  ['take --wait --boot that already waits', ['take', 'Pixel_10', '--boot', '--wait', '30', '--run', 'b']],
] as const) {
  test(`after a give that was killed once the emulator was ending, a ${what} boots it again`, async (t) => {
    const m = machine('limits: {boot_timeout_sec: 10}\n');
    expectExit(await m.dibs(['take', 'Pixel_10', '--boot', '--run', 'a']), 0);
    m.tools.set('hold-shutdown.txt');
    const release = () => rmSync(join(m.tools.state, 'hold-shutdown.txt'), { force: true });
    t.after(release);
    const give = m.dibs(['give', '--run', 'a']);
    await until('the kill was sent', () => emulatorSteps(m).includes('kill'));
    const waiting = next[0] === 'take' ? m.dibs([...next]) : null;
    const busy = await m.dibs(['take', 'Pixel_10', '--run', 'c']);
    expectExit(busy, 2);
    process.kill(Number(errorJson(busy).detail[0].owner_id.split(':')[0]), 'SIGKILL');
    await give;
    release();
    await until('the old emulator has ended', () => Object.keys(m.tools.emus()).length === 0);
    expectExit(await (waiting ?? m.dibs([...next])), 0);
    assert.equal(emulatorSteps(m).filter((x) => x === 'start').length, 2);
  });
}

// Source: a caller of `take --boot` got an emulator another run had booted minutes before, listed as booted, with that run's app still open.
test('an emulator its last holder left running is ended and booted again for the next take --boot, and the new holder\'s own retry leaves it alone', async () => {
  const m = machine();
  await leftRunning(m);
  const b = await m.dibs(['take', 'android:phone', '--boot', '--run', 'b']);
  expectExit(b, 0);
  assert.deepEqual(json(b).booted, [{ resource: 'Pixel_10', platform: 'android', serial: 'emulator-5554' }]);
  assert.deepEqual(emulatorSteps(m), ['start', 'kill', 'start']);
  expectExit(await m.dibs(['take', 'Pixel_10', '--boot', '--run', 'b']), 0);
  assert.deepEqual(emulatorSteps(m), ['start', 'kill', 'start']);
  assert.deepEqual(json(await m.dibs(['give', '--run', 'b'])).shutdown, [{ resource: 'Pixel_10', ok: true }]);
  assert.deepEqual(m.tools.emus(), {});
});

test('a left-running emulator that cannot be ended fails the next take --boot with exit 13, leaves no lease, and the next reap ends it', async () => {
  const m = machine();
  await leftRunning(m);
  const adb = join(m.tools.bin, 'adb');
  const working = readFileSync(adb);
  writeFileSync(join(m.tools.bin, 'adb.real'), working, { mode: 0o755 });
  writeFileSync(adb, '#!/bin/sh\ncase "$*" in *"emu kill"*) echo broken >&2; exit 1 ;; esac\nexec "$(dirname "$0")/adb.real" "$@"\n', { mode: 0o755 });
  const b = await m.dibs(['take', 'Pixel_10', '--boot', '--run', 'b']);
  expectExit(b, 13);
  assert.match(errorJson(b).message, /left Pixel_10 running .*broken/s); // the cause, not a time-out a minute later
  assert.deepEqual(json(await m.dibs(['list'])).leases, []);
  assert.deepEqual(emulatorSteps(m), ['start']);
  writeFileSync(adb, working, { mode: 0o755 });
  assert.deepEqual(json(await m.dibs(['reap'])).shutdown, [{ resource: 'Pixel_10', ok: true }]);
  assert.deepEqual(m.tools.emus(), {});
});

test('a take --boot whose owner is gone and whose emulator the next holder restarted does not end the new holder\'s emulator when it fails', async () => {
  const m = machine();
  m.tools.set('still-booting.txt');
  const owner = doomedWorktree(m.home);
  const a = m.dibs(['take', 'Pixel_10', '--boot', '--checkout', owner.path]);
  await until('the first emulator is listed', () => 'emulator-5554' in m.tools.emus());
  owner.remove();
  const b = m.dibs(['take', 'Pixel_10', '--boot', '--run', 'b']);
  await until('the restart', () => emulatorSteps(m).length === 3);
  expectExit(await a, 13);
  rmSync(join(m.tools.state, 'still-booting.txt'));
  expectExit(await b, 0);
  assert.deepEqual(m.tools.emus(), { 'emulator-5554': 'Pixel_10' });
  assert.deepEqual(json(await m.dibs(['give', '--run', 'b'])).shutdown, [{ resource: 'Pixel_10', ok: true }]); // still accounted for
});

const portWaiters = (m: ReturnType<typeof machine>) => new Set(readFileSync(join(m.tools.state, 'lsof-callers.txt'), 'utf8').trim().split('\n')).size;

// How a take --boot loses its leases to a later call while it still runs. Source of the second way: a caller that cancelled a slow take and
// tried again under the same owner; the first call's failure deleted the lease the second had just printed.
const LOST = [
  {
    how: 'whose owner is gone',
    first: (m: ReturnType<typeof machine>) => ['--checkout', doomedWorktree(m.home).path],
    between: async (m: ReturnType<typeof machine>) => rmSync(join(m.home, 'gone worktree'), { recursive: true }),
  },
  {
    how: 'whose owner gave the devices back and took them again',
    first: () => ['--run', 'b'],
    between: async (m: ReturnType<typeof machine>) => expectExit(await m.dibs(['give', '--run', 'b', '--keep-booted']), 0),
  },
];

for (const lost of LOST) {
  // Source: a failed release run; the first call failed before the next holder had claimed the restart, and its cleanup deleted that holder's
  // row. Its review found that the same cleanup shut down a simulator leased together with the emulator.
  test(`a take --boot ${lost.how} and that fails before the next holder has restarted the emulator ends none of the devices that holder leased`, async () => {
    const m = machine();
    m.tools.set('still-booting.txt');
    const a = m.dibs(['take', SE, 'Pixel_10', '--boot', ...lost.first(m)]);
    await until('the first emulator is listed', () => 'emulator-5554' in m.tools.emus());
    await lost.between(m);
    m.tools.set('listening.txt', '5554\n'); // the ended emulator keeps its port, so the next holder waits until the first call has failed
    const b = m.dibs(['take', SE, 'Pixel_10', '--boot', '--run', 'b']);
    expectExit(await a, 13);
    assert.deepEqual(emulatorSteps(m), ['start', 'kill']);
    rmSync(join(m.tools.state, 'still-booting.txt'));
    m.tools.set('listening.txt');
    expectExit(await b, 0);
    assert.deepEqual(emulatorSteps(m), ['start', 'kill', 'start']);
    assert.deepEqual(m.tools.booted(), [SE]);
    assert.deepEqual(await holders(m), [`${SE} b`, 'Pixel_10 b']);
    const shut = json(await m.dibs(['give', '--run', 'b'])).shutdown as { resource: string; ok: boolean }[];
    assert.deepEqual(shut.filter((r) => r.ok).map((r) => r.resource).sort(), [SE, 'Pixel_10']);
  });

  // Source: review of the same failure; the first call could claim the restart, and when its boot then failed the next holder got no emulator.
  // Once it gave up instead, nobody started the tablet, whose boot it had recorded and the next holder waited for.
  test(`a take --boot ${lost.how} leaves both emulators to the next holder, who restarts the one and starts the other that call had only recorded`, async () => {
    const m = machine('limits: {boot_timeout_sec: 60}\n');
    await leftRunning(m);
    m.tools.set('listening.txt', '5554\n');
    const before = portWaiters(m);
    const devices = ['Pixel_10', 'Medium_Tablet', SE];
    const a = m.dibs(['take', ...devices, '--boot', ...lost.first(m)]);
    await until('the first call waits for the port', () => portWaiters(m) === before + 1);
    await lost.between(m);
    const b = m.dibs(['take', ...devices, '--boot', '--run', 'b']);
    expectExit(await a, 13);
    assert.match(errorJson(await a).message, /its lease is gone/); // not a time-out on the port it still waits for
    assert.deepEqual(m.tools.emus(), {});
    assert.deepEqual(calls(m, /simctl boot /), []);
    m.tools.set('listening.txt');
    expectExit(await b, 0);
    assert.deepEqual(m.tools.emus(), { 'emulator-5554': 'Pixel_10', 'emulator-5556': 'Medium_Tablet' });
    assert.equal(calls(m, /^emulator -avd Medium_Tablet/).length, 1);
    assert.deepEqual(m.tools.booted(), [SE]);
    assert.deepEqual(await holders(m), [`${SE} b`, 'Medium_Tablet b', 'Pixel_10 b']);
  });
}

// Starts a take that has reaped, which sweeps the lease of a dead owner, and that leases nothing until `release`.
const nextTake = async (m: ReturnType<typeof machine>, device: string) => {
  const discoveries = () => calls(m, /simctl list -j$/).length;
  const before = discoveries();
  m.tools.set('hold.txt', 'simctl list -j');
  const ended = m.dibs(['take', device, '--boot', '--run', 'b']);
  await until('the next take asks which devices there are', () => discoveries() === before + 1);
  return { ended, release: () => m.tools.set('hold.txt') };
};

// Source: the test above failed under load. The first call stopped as soon as the next holder's reap had swept its lease, and dropped the
// records of its devices: the next holder was refused a simulator that was still shutting down, with exit 6, or started an emulator on
// another port while the old one of the same AVD was still ending.
test('a take --boot whose owner is gone and that stops before the next holder has leased its simulator leaves it running for that holder', async () => {
  const m = machine();
  m.tools.set('still-booting.txt');
  const owner = doomedWorktree(m.home);
  const a = m.dibs(['take', SE, 'Pixel_10', 'Medium_Tablet', '--boot', '--checkout', owner.path]);
  await until('the first call boots the phone', () => 'emulator-5554' in m.tools.emus());
  owner.remove();
  const b = await nextTake(m, SE);
  rmSync(join(m.tools.state, 'still-booting.txt'));
  expectExit(await a, 13);
  b.release();
  expectExit(await b.ended, 0);
  assert.deepEqual(m.tools.booted(), [SE]);
  assert.deepEqual(calls(m, /simctl shutdown/), []);
});

test('a take --boot whose owner is gone and that stops before the next holder has leased its left-running emulator leaves the restart to that holder', async () => {
  const m = machine();
  await leftRunning(m);
  m.tools.set('listening.txt', '5554\n'); // the ended emulator keeps its port
  const before = portWaiters(m);
  const owner = doomedWorktree(m.home);
  const a = m.dibs(['take', 'Pixel_10', '--boot', '--checkout', owner.path]);
  await until('the first call waits for the port', () => portWaiters(m) === before + 1);
  owner.remove();
  const b = await nextTake(m, 'Pixel_10');
  expectExit(await a, 13);
  b.release();
  await until('the next holder asks for the port', () => portWaiters(m) === before + 2);
  m.tools.set('listening.txt');
  expectExit(await b.ended, 0);
  assert.deepEqual(m.tools.emus(), { 'emulator-5554': 'Pixel_10' });
});

// Source: the same window, for the rule that the next take boots a device whose boot has failed.
test('a take --boot whose owner is gone and whose emulator fails to boot before the next holder has leased it leaves no boot to wait for', async () => {
  const m = machine('limits: {boot_timeout_sec: 10}\n');
  m.tools.set('still-booting.txt');
  const owner = doomedWorktree(m.home);
  const a = m.dibs(['take', 'Pixel_10', '--boot', '--checkout', owner.path]);
  await until('the first call boots the phone', () => 'emulator-5554' in m.tools.emus());
  owner.remove();
  const b = await nextTake(m, 'Pixel_10');
  process.kill(Number(readFileSync(join(m.tools.state, 'pid-emulator-5554.txt'), 'utf8')));
  m.tools.set('emus.json', '{}');
  expectExit(await a, 13);
  rmSync(join(m.tools.state, 'still-booting.txt'));
  b.release();
  expectExit(await b.ended, 0);
  assert.equal(calls(m, /^emulator -avd Pixel_10/).length, 2);
});

// Source: review of the restart; a retry while the first call still ran restarted the emulator a second time and lost its lease.
test('two overlapping take --boot calls of one holder restart a left-running emulator once, and both answer with it leased and accounted for', async () => {
  // Listed, so dibs skips discovery: on a starved processor those tool starts took longer than the 12 s dibs allows them.
  const m = machine('devices: [{id: Pixel_10, platform: android, type: sim, avd: Pixel_10}]\n');
  await leftRunning(m);
  m.tools.set('listening.txt', '5554\n'); // the old emulator still holds its port: both calls wait
  const before = portWaiters(m);
  const calls = [m.dibs(['take', 'Pixel_10', '--boot', '--run', 'b']), m.dibs(['take', 'Pixel_10', '--boot', '--run', 'b'])];
  await until('both calls wait for the port', () => portWaiters(m) === before + 2);
  m.tools.set('listening.txt');
  for (const r of await Promise.all(calls)) {
    expectExit(r, 0);
    assert.deepEqual(json(r).booted, [{ resource: 'Pixel_10', platform: 'android', serial: 'emulator-5554' }]);
  }
  assert.match(emulatorSteps(m).join(), /^start(,kill)+,start$/); // a kill that took longer than dibs waits is sent again by the other call
  assert.deepEqual(json(await m.dibs(['give', '--run', 'b'])).shutdown, [{ resource: 'Pixel_10', ok: true }]);
});

// Source: two overlapping calls on a real emulator; the second met the old one while it was ending and exited 8.
test('a second take --boot of one holder that arrives while the left-running emulator is ending waits for the new one', async () => {
  // Listed, so dibs skips discovery: with it, on a slow machine whose first kill got no answer, the second call ended the old emulator too
  // late for the first, which gives up after 5 s.
  const m = machine('devices: [{id: Pixel_10, platform: android, type: sim, avd: Pixel_10}]\n');
  await leftRunning(m);
  m.tools.set('slow-end.txt', '2000');
  const take = () => m.dibs(['take', 'Pixel_10', '--boot', '--run', 'b']);
  const first = take();
  await until('the first call ended the old emulator', () => emulatorSteps(m).includes('kill'));
  for (const r of await Promise.all([first, take()])) {
    expectExit(r, 0);
    assert.deepEqual(json(r).booted, [{ resource: 'Pixel_10', platform: 'android', serial: 'emulator-5554' }]);
  }
  assert.match(emulatorSteps(m).join(), /^start(,kill)+,start$/); // a kill that took longer than dibs waits is sent again by the other call
  assert.equal(json(await m.dibs(['list'])).leases.length, 1);
});

test('a retry that cannot end the left-running emulator keeps its holder\'s lease, and the retry after it still restarts the emulator', async () => {
  const m = machine();
  await leftRunning(m);
  expectExit(await m.dibs(['take', 'Pixel_10', '--run', 'b']), 0);
  const db = openRegistry(m.home);
  db.exec('UPDATE booted SET due = 2'); // what a take --boot killed before the restart leaves behind
  db.close();
  m.tools.set('name-of-emulator-5554.txt', 'Someone_Elses_AVD'); // dibs ends only a serial that answers with its AVD
  const failed = await m.dibs(['take', 'Pixel_10', '--boot', '--run', 'b']);
  expectExit(failed, 13);
  assert.match(errorJson(failed).message, /Someone_Elses_AVD/);
  assert.equal(json(await m.dibs(['list'])).leases.length, 1);
  rmSync(join(m.tools.state, 'name-of-emulator-5554.txt'));
  expectExit(await m.dibs(['take', 'Pixel_10', '--boot', '--run', 'b']), 0);
  assert.deepEqual(emulatorSteps(m), ['start', 'kill', 'start']);
});

test('a take --boot that fails after another call of its holder claimed the restart leaves that call its lease and its emulator', async () => {
  const m = machine();
  await leftRunning(m);
  m.tools.set('listening.txt', '5554\n');
  const before = portWaiters(m);
  const first = m.dibs(['take', 'Pixel_10', '--boot', '--run', 'b']);
  await until('the call waits for the port', () => portWaiters(m) === before + 1);
  // The other call has claimed the boot; its emulator answers the first call with a wrong name, so that one fails at once.
  m.tools.set('emus.json', JSON.stringify({ 'emulator-5554': 'Someone_Elses_AVD' }));
  const db = openRegistry(m.home);
  db.prepare('UPDATE booted SET due = 0, booted_at = ?').run(new Date().toISOString());
  db.prepare('INSERT INTO open_calls SELECT resource, ?, since, gives FROM open_calls').run(`${process.pid}:`); // a process that runs
  db.close();
  expectExit(await first, 13);
  assert.deepEqual(json(await m.dibs(['list'])).leases.map((l: { resource: string }) => l.resource), ['Pixel_10']);
  assert.deepEqual(emulatorSteps(m), ['start', 'kill']);
});

// Source: README, a call whose lease is gone exits 13. The lease ended while the last device booted, and the call printed it all the same.
for (const [call, args] of [
  ['take', ['take', SE, '--boot', '--run', 'a']],
  ['run', ['run', '--take', SE, '--boot', '--run', 'a', '--', 'sh', '-c', ': > "$HOME_OF_TEST/ran"']],
] as const) {
  test(`a ${call} --boot whose lease is given back while the device boots exits 13 and answers with no lease`, async () => {
    const m = machine();
    m.tools.set('hold.txt', 'simctl bootstatus');
    const booting = m.dibs([...args], { HOME_OF_TEST: m.home });
    await until('the boot', () => calls(m, /simctl bootstatus/).length === 1);
    expectExit(await m.dibs(['give', '--run', 'a', '--keep-booted']), 0);
    m.tools.set('hold.txt');
    const r = await booting;
    expectExit(r, 13);
    assert.equal(r.stdout, '');
    assert.match(errorJson(r).message, /its lease ended/);
    assert.equal(existsSync(join(m.home, 'ran')), false);
    assert.deepEqual(await holders(m), []);
    assert.notEqual(idleSince(m.home), null); // the give's --keep-booted stands
  });
}

// An emulator that adb leaves out of an answer while it runs: its console and adb ports stay taken. Its record is older than any boot.
const missed = (m: ReturnType<typeof machine>, minutes = 11) => {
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
  const m = machine();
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
    const m = machine();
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

// Source: a failed take --boot gave a running device back and started its idle time only after its shutdowns; a kill in between left it for good.
test('a failed take --boot starts the idle time of a running device as it gives it back, before it shuts anything down', async (t) => {
  const m = machine();
  expectExit(await m.dibs(['take', SE, '--boot', '--run', 'a']), 0);
  expectExit(await m.dibs(['give', '--run', 'a', '--keep-booted']), 0);
  m.tools.set('fail-emulator.txt');
  m.tools.set('hold-shutdown.txt');
  const release = () => rmSync(join(m.tools.state, 'hold-shutdown.txt'), { force: true });
  t.after(release);
  const failed = m.dibs(['take', SE, PRO_MAX, 'Pixel_10', '--boot', '--run', 'b']);
  await until('the shutdown of the simulator this call booted', () => calls(m, /simctl shutdown/).length === 1);
  const db = openRegistry(m.home);
  const row = db.prepare('SELECT idle_since, (SELECT count(*) FROM leases WHERE leases.resource = booted.resource) AS leases FROM booted WHERE key = ?').get(SE) as { idle_since: string | null; leases: number };
  db.close();
  assert.equal(row.leases, 0);
  assert.notEqual(row.idle_since, null);
  release();
  expectExit(await failed, 13);
});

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

// Source: README, a failed boot shuts down what the call started. A plain give during the boot drops the record before the boot is over:
// `simctl bootstatus -b` then boots the simulator again, and an emulator adb does not know yet goes on starting.
test('a take --boot whose simulator is given back while it boots leaves nothing running', async () => {
  const m = machine();
  m.tools.set('hold.txt', 'simctl bootstatus');
  const booting = m.dibs(['take', SE, '--boot', '--run', 'a']);
  await until('the boot', () => calls(m, /simctl bootstatus/).length === 1);
  expectExit(await m.dibs(['give', '--run', 'a']), 0);
  m.tools.set('hold.txt');
  expectExit(await booting, 13);
  assert.deepEqual(m.tools.booted(), []);
  assert.deepEqual(await holders(m), []);
});

test('a take --boot whose emulator is given back before adb knows it leaves nothing running', async () => {
  const m = machine();
  m.tools.set('hold-listing.txt');
  const booting = m.dibs(['take', 'Pixel_10', '--boot', '--run', 'a']);
  await until('the emulator starts', () => existsSync(join(m.tools.state, 'pid-emulator-5554.txt')));
  const pid = Number(readFileSync(join(m.tools.state, 'pid-emulator-5554.txt'), 'utf8'));
  expectExit(await m.dibs(['give', '--run', 'a']), 0);
  rmSync(join(m.tools.state, 'hold-listing.txt'));
  expectExit(await booting, 13);
  assert.equal(existsSync(join(m.tools.state, `ended-${pid}.txt`)), true);
  assert.deepEqual(await holders(m), []);
});

// Source: README, a failed boot gives back what it leased. A write that fails stands for a registry that stayed locked at the check
// after the boots: a real lock would have to be let go between two waits whose length SQLite does not measure by the clock.
for (const [call, args] of [
  ['take', ['take', SE, '--boot', '--run', 'a']],
  ['run', ['run', '--take', SE, '--boot', '--run', 'a', '--', 'true']],
] as const) {
  test(`a ${call} --boot whose closing check fails in the registry shuts the device down and gives it back`, async () => {
    const m = machine();
    m.tools.set('hold.txt', 'simctl bootstatus');
    const booting = m.dibs([...args]);
    await until('the boot', () => calls(m, /simctl bootstatus/).length === 1);
    const db = openRegistry(m.home);
    db.exec("CREATE TRIGGER fail_answer BEFORE UPDATE ON open_calls BEGIN SELECT RAISE(ABORT, 'the registry failed'); END");
    db.close();
    m.tools.set('hold.txt');
    const r = await booting;
    expectExit(r, 1);
    assert.equal(errorJson(r).message, 'the registry failed');
    assert.deepEqual(m.tools.booted(), []);
    assert.deepEqual(await holders(m), []);
  });
}
