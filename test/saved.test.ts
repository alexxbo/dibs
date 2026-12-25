// Intent: the user's choice of an opt-in return to a saved state instead of a wipe: `dibs save` keeps the state of an
// emulator the caller holds, `take --boot --saved` and `run --boot --saved` start from it, nothing is discarded without
// the flag, and a missing or unusable state fails the call instead of handing over an emulator that was not cleaned.
// The tools are stateful stand-ins (stubLifecycle): no test boots a real emulator.
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { cli, errorJson, expectExit, json, scratch, stubLifecycle } from './helpers.ts';

const fixture = (name: string) => readFileSync(fileURLToPath(new URL(`./fixtures/${name}`, import.meta.url)), 'utf8');
const PLAIN = '-no-snapshot-save -no-window -gpu swiftshader_indirect';
const RESTORE = `${PLAIN} -snapshot dibs_headless -force-snapshot-load`;

function machine(limits = '') {
  const home = scratch();
  writeFileSync(join(home, 'inventory.yaml'), `limits: {memory_budget_gb: 18${limits}}\n`);
  for (const n of ['Pixel_10', 'Medium_Tablet']) {
    mkdirSync(join(home, 'avd', `${n}.avd`), { recursive: true });
    writeFileSync(join(home, 'avd', `${n}.avd`, 'config.ini'), fixture(`avd/${n}.config.ini`));
  }
  const tools = stubLifecycle({
    simctl: JSON.parse(fixture('simctl-list.json')),
    capabilities: JSON.parse(fixture('capabilities.json')),
    xctrace: fixture('xctrace-devices.txt'),
    avds: ['Pixel_10', 'Medium_Tablet'],
  });
  const dibs = (...args: string[]) => cli(home, args, { env: { ...tools.env, ANDROID_AVD_HOME: join(home, 'avd') } });
  const starts = () => tools.callLog().split('\n').filter((l) => l.startsWith('emulator -avd')).map((l) => l.replace(/^emulator -avd (\S+) -port \d+ /, '$1 '));
  const state = (avd: string, name = 'dibs_headless') => join(home, 'avd', `${avd}.avd`, 'snapshots', name, 'snapshot.pb');
  const leases = async () => json(await dibs('list')).leases.map((l: { resource: string }) => l.resource);
  return { home, tools, dibs, starts, state, leases };
}

// A machine where owner a has saved Pixel_10 without a window and given it back, running or shut down.
async function saved(give: string[] = [], limits = '') {
  const m = machine(limits);
  expectExit(await m.dibs('take', 'Pixel_10', '--boot', '--headless', '--run', 'a'), 0);
  expectExit(await m.dibs('save', 'Pixel_10', '--run', 'a'), 0);
  expectExit(await m.dibs('give', '--run', 'a', ...give), 0);
  return m;
}

test('save writes the state of the way the emulator runs, under a name of dibs', async () => {
  const m = machine();
  expectExit(await m.dibs('take', 'Pixel_10', '--boot', '--headless', '--run', 'a'), 0);
  const r = await m.dibs('save', 'Pixel_10', '--run', 'a');
  expectExit(r, 0);
  assert.deepEqual(json(r), { resource: 'Pixel_10', state: 'dibs_headless', serial: 'emulator-5554' });
  assert.match(m.tools.callLog(), /adb -s emulator-5554 emu avd snapshot save dibs_headless/);
});

test('take --boot --saved ends an emulator the last holder left running and starts it from the saved state', async () => {
  const m = await saved(['--keep-booted']);
  const r = await m.dibs('take', 'Pixel_10', '--boot', '--headless', '--saved', '--run', 'b');
  expectExit(r, 0);
  assert.deepEqual(json(r).booted, [{ resource: 'Pixel_10', platform: 'android', serial: 'emulator-5554' }]);
  assert.match(m.tools.callLog(), /emu kill/);
  assert.deepEqual(m.starts(), [`Pixel_10 ${PLAIN}`, `Pixel_10 ${RESTORE}`]);
});

test('without --saved an emulator starts as before, whatever was saved', async () => {
  const m = await saved();
  expectExit(await m.dibs('take', 'Pixel_10', '--boot', '--headless', '--run', 'b'), 0);
  assert.deepEqual(m.starts(), [`Pixel_10 ${PLAIN}`, `Pixel_10 ${PLAIN}`]);
});

test('a retry of take --boot --saved leaves the emulator it restored; a holder whose emulator was started without the state gets it restarted', async () => {
  const m = await saved();
  expectExit(await m.dibs('take', 'Pixel_10', '--boot', '--headless', '--saved', '--run', 'b'), 0);
  expectExit(await m.dibs('take', 'Pixel_10', '--boot', '--headless', '--saved', '--run', 'b'), 0);
  assert.equal(m.starts().length, 2);
  expectExit(await m.dibs('give', '--run', 'b'), 0);
  expectExit(await m.dibs('take', 'Pixel_10', '--boot', '--headless', '--run', 'c'), 0);
  expectExit(await m.dibs('take', 'Pixel_10', '--boot', '--headless', '--saved', '--run', 'c'), 0);
  assert.deepEqual(m.starts().slice(2), [`Pixel_10 ${PLAIN}`, `Pixel_10 ${RESTORE}`]);
});

test('run --boot --saved starts its command on the restored emulator', async () => {
  const m = await saved();
  const r = await m.dibs('run', '--take', 'Pixel_10', '--boot', '--headless', '--saved', '--run', 'b', '--', 'sh', '-c', 'echo $DIBS_SERIAL_PIXEL_10');
  expectExit(r, 0);
  assert.equal(r.stdout.trim(), 'emulator-5554');
  assert.equal(m.starts()[1], `Pixel_10 ${RESTORE}`);
});

test('a class takes the emulator that has a saved state, and fails when none has', async () => {
  const m = machine();
  const none = await m.dibs('take', 'android:tablet', '--boot', '--headless', '--saved', '--run', 'a');
  expectExit(none, 13);
  assert.match(errorJson(none).message, /no saved state .*dibs save/);
  mkdirSync(join(m.state('Pixel_10'), '..'), { recursive: true });
  writeFileSync(m.state('Pixel_10'), '');
  const r = await m.dibs('take', 'Medium_Tablet|Pixel_10', '--boot', '--headless', '--saved', '--run', 'a');
  expectExit(r, 0);
  assert.equal(json(r).leases[0].resource, 'Pixel_10');
});

test('with no saved state for this way of starting, take --saved fails before it ends or leases anything', async () => {
  const m = await saved(['--keep-booted']);
  const r = await m.dibs('take', 'Pixel_10', '--boot', '--saved', '--run', 'b'); // with a window: only the other state exists
  expectExit(r, 13);
  assert.deepEqual(errorJson(r).detail, { resource: 'Pixel_10', state: 'dibs_window' });
  assert.deepEqual(await m.leases(), []);
  assert.doesNotMatch(m.tools.callLog(), /emu kill/);
  assert.equal(m.starts().length, 1);
});

test('a saved state that does not load fails the take and leaves no lease and no emulator', async () => {
  const m = await saved();
  m.tools.set('fail-load.txt');
  const r = await m.dibs('take', 'Pixel_10', '--boot', '--headless', '--saved', '--run', 'b');
  expectExit(r, 13);
  assert.match(errorJson(r).message, /dibs save again/);
  assert.deepEqual([await m.leases(), m.tools.emus(), existsSync(m.state('Pixel_10'))], [[], {}, false]);
});

test('an emulator that boots without having loaded the state is never handed over', async () => {
  const m = await saved([], ', boot_timeout_sec: 10');
  m.tools.set('silent-load.txt');
  const r = await m.dibs('take', 'Pixel_10', '--boot', '--headless', '--saved', '--run', 'b');
  expectExit(r, 13);
  assert.deepEqual([await m.leases(), m.tools.emus()], [[], {}]);
});

test('an emulator dibs did not boot is neither restarted from a state nor saved', async () => {
  const m = await saved();
  m.tools.set('emus.json', JSON.stringify({ 'emulator-5554': 'Pixel_10' })); // started by hand
  expectExit(await m.dibs('adopt', 'Pixel_10', '--run', 'b'), 0);
  const take = await m.dibs('take', 'Pixel_10', '--boot', '--headless', '--saved', '--run', 'b');
  expectExit(take, 13);
  assert.match(errorJson(take).message, /dibs did not start it/);
  expectExit(await m.dibs('save', 'Pixel_10', '--run', 'b'), 12);
  assert.deepEqual(m.tools.emus(), { 'emulator-5554': 'Pixel_10' });
  assert.deepEqual(await m.leases(), ['Pixel_10']);
});

test('save refuses an emulator the caller does not hold, and reports a console that refuses', async () => {
  const m = machine();
  expectExit(await m.dibs('save', 'Pixel_10', '--run', 'a'), 9);
  expectExit(await m.dibs('take', 'Pixel_10', '--boot', '--headless', '--run', 'a'), 0);
  expectExit(await m.dibs('save', 'Pixel_10', '--run', 'b'), 4);
  // A refusal of the console of emulator 37.3, recorded on a snapshot command (2026-12-25).
  m.tools.set('refuse-save.txt', "KO: Snapshot load failure: snapshot doesn't exist");
  const r = await m.dibs('save', 'Pixel_10', '--run', 'a');
  expectExit(r, 15);
  assert.match(errorJson(r).message, /KO: Snapshot load failure/);
});

test('--saved is for emulators and needs --boot', async () => {
  const m = machine();
  for (const selector of ['ios:iphone', '0F2816C9-13A9-4464-8CA0-C37A1E18013B']) {
    const r = await m.dibs('take', selector, '--boot', '--saved', '--run', 'a');
    expectExit(r, 1);
    assert.match(errorJson(r).message, /Android emulators only/);
  }
  const noBoot = await m.dibs('take', 'Pixel_10', '--saved', '--run', 'a');
  expectExit(noBoot, 1);
  assert.match(errorJson(noBoot).message, /--saved needs --boot/);
  assert.deepEqual([await m.leases(), m.starts()], [[], []]);
});
