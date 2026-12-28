// Intent: the user's choice of an opt-in return to a saved state instead of a wipe: `dibs save` keeps the state of an
// emulator the caller holds, `take --boot --saved` and `run --boot --saved` start from it, nothing is discarded without
// the flag, and a missing or unusable state fails the call instead of handing over an emulator that was not cleaned.
// The tools are stateful stand-ins (stubLifecycle): no test boots a real emulator.
import assert from 'node:assert/strict';
import type { ChildProcess } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { hasState } from '../src/saved.ts';
import { bothWaitFor, cli, cliPath, errorJson, expectExit, json, scratch, SLOW_TOOLS, stubLifecycle, until } from './helpers.ts';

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
  const env = { ...tools.env, ANDROID_AVD_HOME: join(home, 'avd') };
  const dibs = (...args: string[]) => cli(home, args, { env, preload: SLOW_TOOLS });
  const starts = () => tools.callLog().split('\n').filter((l) => l.startsWith('emulator -avd')).map((l) => l.replace(/^emulator -avd (\S+) -port \d+ /, '$1 '));
  const state = (avd: string, name = 'dibs_headless') => join(home, 'avd', `${avd}.avd`, 'snapshots', name, 'snapshot.pb');
  const leases = async () => json(await dibs('list')).leases.map((l: { resource: string }) => l.resource);
  return { home, tools, env, dibs, starts, state, leases };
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

// Source: after a pin moved to the emulator of another run, save went by the lease of the run that held the pin. dibs 0.3.0 took both leases:
// it recorded no device with them.
test('after a pin moved to an emulator, only the run that holds the emulator can save it', async () => {
  const m = machine();
  const limits = readFileSync(join(m.home, 'inventory.yaml'), 'utf8');
  const pin = (avd: string) => writeFileSync(join(m.home, 'inventory.yaml'), `${limits}pin: {droid: ${avd}}\n`);
  pin('Pixel_10');
  expectExit(await m.dibs('take', 'droid', '--run', 'a'), 0);
  expectExit(await m.dibs('take', 'Medium_Tablet', '--boot', '--headless', '--run', 'b'), 0);
  const db = new DatabaseSync(join(m.home, 'leases.db'));
  db.exec('DELETE FROM leased_devices');
  db.close();
  pin('Medium_Tablet');
  const refused = await m.dibs('save', 'droid', '--run', 'a');
  expectExit(refused, 4);
  assert.match(errorJson(refused).message, /Medium_Tablet \(run b\)/);
  assert.doesNotMatch(m.tools.callLog(), /snapshot save/);
  const kept = await m.dibs('save', 'droid', '--run', 'b');
  expectExit(kept, 0);
  assert.deepEqual(json(kept), { resource: 'Medium_Tablet', state: 'dibs_headless', serial: 'emulator-5554' });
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

// Source: the user's answer on the review: restore on every call, and busy while another run of the owner uses the emulator.
test('every take --boot --saved restores again, also for the holder of the emulator', async () => {
  const m = await saved();
  expectExit(await m.dibs('take', 'Pixel_10', '--boot', '--headless', '--saved', '--run', 'b'), 0);
  expectExit(await m.dibs('take', 'Pixel_10', '--boot', '--headless', '--saved', '--run', 'b'), 0);
  assert.deepEqual(m.starts().slice(1), [`Pixel_10 ${RESTORE}`, `Pixel_10 ${RESTORE}`]);
  expectExit(await m.dibs('give', '--run', 'b'), 0);
  expectExit(await m.dibs('take', 'Pixel_10', '--boot', '--headless', '--run', 'c'), 0);
  expectExit(await m.dibs('take', 'Pixel_10', '--boot', '--headless', '--saved', '--run', 'c'), 0);
  assert.deepEqual(m.starts().slice(3), [`Pixel_10 ${PLAIN}`, `Pixel_10 ${RESTORE}`]);
});

// Source: README, take --saved is busy while a run or boot of the same owner uses the emulator. Under the new id of an emulator renamed in
// inventory.yaml, it restored the state under that run.
for (const [when, held, id] of [['', 'Pixel_10', 'Pixel_10'], [', also under the id it was renamed to since', 'phone', 'warm']] as const) {
  test(`take --saved is busy while a run of the same owner uses the emulator${when}, and leaves it running`, async (t) => {
    const m = await saved();
    const inventory = readFileSync(join(m.home, 'inventory.yaml'), 'utf8');
    const listAs = (name: string) => writeFileSync(join(m.home, 'inventory.yaml'), `${inventory}devices:\n  - {id: ${name}, platform: android, type: sim, avd: Pixel_10}\n`);
    if (held !== 'Pixel_10') listAs(held);
    const done = join(m.home, 'done');
    t.after(() => writeFileSync(done, '')); // or a failed assertion leaves the run's command waiting, and the test file never ends
    const running = m.dibs('run', '--take', held, '--boot', '--headless', '--run', 'b', '--', 'sh', '-c', 'touch "$0.started"; while [ ! -e "$0" ]; do sleep 0.05; done', done);
    await until('the command of the run started', () => existsSync(`${done}.started`));
    if (id !== held) listAs(id);
    const r = await m.dibs('take', id, '--boot', '--headless', '--saved', '--run', 'b');
    expectExit(r, 2);
    assert.equal(errorJson(r).error, 'busy');
    assert.deepEqual([m.tools.emus(), m.starts().length], [{ 'emulator-5554': 'Pixel_10' }, 2]);
    writeFileSync(done, '');
    expectExit(await running, 0);
  });
}

test('a second take --saved joins the restore its owner is still making', async (t) => {
  const m = await saved();
  m.tools.set('still-booting.txt');
  t.after(() => rmSync(join(m.tools.state, 'still-booting.txt'), { force: true })); // a failed assertion must not leave a boot waiting
  const first = m.dibs('take', 'Pixel_10', '--boot', '--headless', '--saved', '--run', 'b');
  await until('the restore began', () => m.starts().length === 2);
  const second = m.dibs('take', 'Pixel_10', '--boot', '--headless', '--saved', '--run', 'b');
  await Promise.race([bothWaitFor(m, 'Pixel_10'), second]); // a refused second call never joins, and the first one boots for up to 300 s
  rmSync(join(m.tools.state, 'still-booting.txt'));
  expectExit(await first, 0);
  expectExit(await second, 0);
  assert.equal(m.starts().length, 2);
});

test('a script inside dibs run can restore the emulator of that run', async () => {
  const m = await saved();
  const inner = [process.execPath, '--disable-warning=ExperimentalWarning', '--import', SLOW_TOOLS, cliPath, 'take', 'Pixel_10', '--boot', '--headless', '--saved', '--run', 'b'];
  expectExit(await m.dibs('run', '--take', 'Pixel_10', '--boot', '--headless', '--run', 'b', '--', ...inner), 0);
  assert.deepEqual(m.starts().slice(1), [`Pixel_10 ${PLAIN}`, `Pixel_10 ${RESTORE}`]);
  assert.deepEqual([m.tools.emus(), await m.leases()], [{}, []]);
});

// The --saved twin of the plain take's test in failed-boots.test.ts.
test('a repeated take --saved does not start a second emulator while adb does not list the first', async () => {
  const m = await saved();
  expectExit(await m.dibs('take', 'Pixel_10', '--boot', '--headless', '--saved', '--run', 'b'), 0);
  m.tools.set('emus.json', '{}'); // as if it were still starting
  const r = await m.dibs('take', 'Pixel_10', '--boot', '--headless', '--saved', '--run', 'b');
  expectExit(r, 2);
  assert.equal(m.starts().length, 2);
});

test('take --saved after a restart that was cut short waits for that emulator to end', async () => {
  const m = await saved(['--keep-booted']);
  m.tools.set('slow-end.txt', '60000');
  let first: ChildProcess | undefined;
  const cut = cli(m.home, ['take', 'Pixel_10', '--boot', '--headless', '--saved', '--run', 'b'], { env: m.env, spawned: (p) => (first = p) });
  await until('the restart ends the old emulator', () => m.tools.callLog().includes('emu kill'));
  first!.kill('SIGKILL');
  await cut;
  // adb no longer lists it, but its console port is still taken.
  m.tools.set('emus.json', '{}');
  m.tools.set('listening.txt', '5554');
  const asked = () => readFileSync(join(m.tools.state, 'lsof-callers.txt'), 'utf8').split('\n').length;
  const before = asked();
  const second = m.dibs('take', 'Pixel_10', '--boot', '--headless', '--saved', '--run', 'b');
  await until('the second call asks about the port again', () => asked() > before + 2);
  m.tools.set('listening.txt', '');
  const r = await second;
  expectExit(r, 0);
  assert.equal(json(r).booted[0].serial, 'emulator-5554');
});

test('a restore that has ended is not joined while its take still boots another emulator', async (t) => {
  const m = await saved();
  expectExit(await m.dibs('take', 'Medium_Tablet', '--boot', '--headless', '--run', 'a'), 0);
  expectExit(await m.dibs('save', 'Medium_Tablet', '--run', 'a'), 0);
  expectExit(await m.dibs('give', '--run', 'a'), 0);
  m.tools.set('still-booting.txt', 'emulator-5556');
  t.after(() => rmSync(join(m.tools.state, 'still-booting.txt'), { force: true })); // a failed assertion must not leave a boot waiting
  const first = m.dibs('take', 'Pixel_10', 'Medium_Tablet', '--boot', '--headless', '--saved', '--run', 'b');
  await until('the second restore began', () => m.starts().length === 4);
  const r = await m.dibs('take', 'Pixel_10', '--boot', '--headless', '--saved', '--run', 'b');
  expectExit(r, 2);
  rmSync(join(m.tools.state, 'still-booting.txt'));
  expectExit(await first, 0);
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
  assert.match(errorJson(none).message, /no saved state for android:tablet .*dibs save Medium_Tablet$/);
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
  const m = await saved([], ', boot_timeout_sec: 10');
  m.tools.set('fail-load.txt');
  const r = await m.dibs('take', 'Pixel_10', '--boot', '--headless', '--saved', '--run', 'b');
  expectExit(r, 13);
  assert.match(errorJson(r).message, /dibs save again/);
  assert.deepEqual([await m.leases(), m.tools.emus(), existsSync(m.state('Pixel_10'))], [[], {}, false]);
});

test('an emulator that boots without having loaded the state is never handed over', async () => {
  const m = await saved([], ', boot_timeout_sec: 10');
  // The start before this one did load it: its log says nothing about the next start.
  expectExit(await m.dibs('take', 'Pixel_10', '--boot', '--headless', '--saved', '--run', 'a'), 0);
  expectExit(await m.dibs('give', '--run', 'a'), 0);
  m.tools.set('silent-load.txt');
  const r = await m.dibs('take', 'Pixel_10', '--boot', '--headless', '--saved', '--run', 'b');
  expectExit(r, 13);
  assert.match(errorJson(r).message, /did not confirm that its saved state loaded/);
  assert.deepEqual([await m.leases(), m.tools.emus()], [[], {}]);
});

// Source: audit of 2026-12-26, "the emulator log in the dibs home only grows".
test('each start of an emulator gets a new log, and only the log of the start before it is kept', async () => {
  const m = await saved();
  for (const flags of [['--saved'], []]) {
    expectExit(await m.dibs('take', 'Pixel_10', '--boot', '--headless', ...flags, '--run', 'b'), 0);
    expectExit(await m.dibs('give', '--run', 'b'), 0);
  }
  const logs = readdirSync(m.home).filter((f) => f.startsWith('emulator-')).sort();
  assert.deepEqual(logs, ['emulator-Pixel_10.log', 'emulator-Pixel_10.log.1']);
  const read = logs.map((f) => readFileSync(join(m.home, f), 'utf8'));
  assert.deepEqual(read.map((l) => l.split('Android emulator version').length - 1), [1, 1]);
  assert.deepEqual(read.map((l) => l.includes('Successfully loaded snapshot')), [false, true]); // the second of the three starts is the restored one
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

// Source: dibs save exited 9 for its own owner once the pin of the emulator was renamed.
test('save finds the lease of an emulator whose pin was renamed, and refuses another owner', async () => {
  const m = machine();
  const pin = (id: string) => writeFileSync(join(m.home, 'inventory.yaml'), `pin: {${id}: Pixel_10}\nlimits: {memory_budget_gb: 18}\n`);
  pin('droid');
  expectExit(await m.dibs('take', 'droid', '--boot', '--headless', '--run', 'a'), 0);
  pin('second');
  expectExit(await m.dibs('save', 'second', '--run', 'b'), 4);
  assert.equal(existsSync(m.state('Pixel_10')), false);
  expectExit(await m.dibs('save', 'second', '--run', 'a'), 0);
  assert.equal(existsSync(m.state('Pixel_10')), true);
});

// Source: README, `dibs save` is for an emulator dibs booted, and an adopt answers with such a one although its shutdown had failed before.
test('save takes an emulator that its holder adopted after a shutdown that failed', async () => {
  const m = machine();
  expectExit(await m.dibs('take', 'Pixel_10', '--boot', '--headless', '--run', 'a'), 0);
  m.tools.set('fail-adb.txt');
  expectExit(await m.dibs('give', '--run', 'a'), 8);
  rmSync(join(m.tools.state, 'fail-adb.txt'));
  expectExit(await m.dibs('adopt', 'Pixel_10', '--run', 'a'), 0);
  expectExit(await m.dibs('save', 'Pixel_10', '--run', 'a'), 0);
  assert.ok(existsSync(m.state('Pixel_10')));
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

// Intent: a moved AVD home leaves a stale path in <avd>.ini, and the state saved beside the .ini is still found.
test('a stale path in <avd>.ini does not hide the state saved in the folder beside it', () => {
  const home = scratch();
  const dir = join(home, 'Pixel_10.avd');
  mkdirSync(join(dir, 'snapshots', 'dibs_headless'), { recursive: true });
  writeFileSync(join(dir, 'config.ini'), fixture('avd/Pixel_10.config.ini'));
  writeFileSync(join(dir, 'snapshots', 'dibs_headless', 'snapshot.pb'), '');
  writeFileSync(join(home, 'Pixel_10.ini'), `path=${join(home, 'gone', 'Pixel_10.avd')}\n`);
  assert.equal(hasState(home, 'Pixel_10', 'headless'), true);
});
