// Intent: the user's choice of an opt-in return to a saved state instead of a wipe: `dibs save` keeps the state of an
// emulator the caller holds, `take --boot --saved` and `run --boot --saved` start from it, nothing is discarded without
// the flag, and a missing or unusable state fails the call instead of handing over an emulator that was not cleaned.
import assert from 'node:assert/strict';
import type { ChildProcess } from 'node:child_process';
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { bothWaitFor, cli, cliPath, errorJson, expectExit, json, SLOW_TOOLS, until, untilWritten } from './helpers.ts';
import { machine, saved, PLAIN, RESTORE } from './saved-machine.ts';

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
    const running = m.dibs('run', '--take', held, '--boot', '--headless', '--run', 'b', '--', 'sh', '-c', `touch "$0.started"; ${untilWritten('$0')}`, done);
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
