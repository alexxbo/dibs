// Intent: a `take --boot` or `run --boot` that fails, or whose lease ends while it boots, gives back what it leased and shuts down what it
// started, and leaves alone what someone else, or another call of its owner, uses.
// The tools are stateful stand-ins (stubLifecycle): no test boots a real simulator or emulator.
// Most cases drive the boot module on a controlled clock (controlled.ts). Those that need a process start dibs itself (`processMachine`):
// a `dibs run`, the command line's answer to a failed boot, and a tool that a test holds while dibs waits for it synchronously.
import assert from 'node:assert/strict';
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { openRegistry } from '../src/registry.ts';
import { errorJson, expectExit, isRunning, json, until } from './helpers.ts';
import { machine } from './controlled.ts';
import { LONG_BOOTS, PRO_MAX, SE, ageIdle, calls, holders, idleSince, machine as processMachine, strangerOn, withBudget } from './machine.ts';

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

test('a failed boot ends the emulator process dibs started, not only a serial adb lists', async () => {
  const m = processMachine();
  m.tools.set('name-of-emulator-5554.txt', 'Someone_Elses_AVD');
  expectExit(await m.dibs(['take', 'Pixel_10', '--boot', '--run', 'a']), 13);
  const pid = Number(readFileSync(join(m.tools.state, 'pid-emulator-5554.txt'), 'utf8'));
  await until('the stand-in emulator has ended', () => !isRunning(pid));
});

// Source: review of the emulator restart; a warm simulator leased together with an emulator that did not boot ran on for good.
for (const [call, args] of [
  ['take', ['take', SE, 'Pixel_10', '--boot', '--run', 'b']],
  ['run', ['run', '--take', SE, '--take', 'Pixel_10', '--boot', '--run', 'b', '--', 'true']],
] as const) {
  test(`a ${call} --boot that fails starts the idle time of a device it leased that was already running, and reap ends the device after it`, async () => {
    const m = call === 'run' ? processMachine('limits: {idle_minutes: 10}\n') : machine('limits: {idle_minutes: 10}\n');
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
    const m = call === 'run' ? processMachine() : machine();
    m.tools.set('fail-boot.txt');
    m.tools.set('slow-exit.txt', '2000');
    const failed = m.dibs([...args]);
    const pidFile = join(m.tools.state, 'pid-emulator-5554.txt');
    await m.until('the emulator starts', () => existsSync(pidFile));
    const pid = m.emulator();
    const lease = openRegistry(m.home).prepare("SELECT 1 FROM leases WHERE resource = 'Pixel_10'");
    // Not from the kill on: dibs ends an emulator over adb or with a signal, and only adb logs it.
    await m.until('the lease is gone', () => !lease.get());
    assert.equal(m.alive(pid), false);
    expectExit(await failed, 13);
    assert.equal(errorJson(await failed).detail.resource, SE); // the emulator was ready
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

test('a retried take --boot of a held emulator that is still booting does not start a second emulator', async () => {
  const m = machine(LONG_BOOTS);
  expectExit(await m.dibs(['take', 'Pixel_10', '--boot', '--run', 'a']), 0);
  const listed = JSON.stringify(m.tools.emus());
  m.tools.set('hold-listing.txt'); // a second emulator, if dibs starts one, lists itself only after the test has listed the first one again
  m.tools.set('emus.json', '{}'); // as if the first one were still starting
  const asked = () => calls(m, /getprop sys\.boot_completed/).length;
  const before = asked();
  const second = m.dibs(['take', 'Pixel_10', '--boot', '--run', 'a']);
  await m.until('the retry waits for an emulator', () => asked() > before);
  m.tools.set('emus.json', listed);
  rmSync(join(m.tools.state, 'hold-listing.txt'));
  expectExit(await second, 0);
  assert.equal(calls(m, /^emulator -avd/).length, 1);
});

// Source: a take of a simulator and an emulator failed on the simulator; the next take of the emulator started nothing, waited the whole
// boot timeout and exited 13, because the failed one had recorded that boot.
test('after a take --boot fails on its first device, the next take --boot of the device it never started boots that device', async () => {
  const m = machine(LONG_BOOTS);
  m.tools.set('fail-boot.txt');
  expectExit(await m.dibs(['take', SE, 'Pixel_10', '--boot', '--run', 'a']), 13);
  assert.deepEqual(calls(m, /^emulator -avd/), []);
  strangerOn(m, 5554); // the port the failed call had recorded for the emulator
  const b = await m.dibs(['take', 'Pixel_10', '--boot', '--run', 'b']);
  expectExit(b, 0);
  assert.deepEqual(json(b).booted, [{ resource: 'Pixel_10', platform: 'android', serial: 'emulator-5556' }]);
  assert.deepEqual(m.tools.emus(), { 'emulator-5554': 'Someone_Elses_AVD', 'emulator-5556': 'Pixel_10' });
});

// Source: the same failure, when the next take is of the same owner and comes while the first still boots its first device.
test('a take --boot of a device another call of its holder has not started yet boots it, and keeps it when that call fails', async () => {
  const m = processMachine(LONG_BOOTS);
  m.tools.set('still-booting.txt');
  const first = m.dibs(['run', '--take', 'Medium_Tablet', '--take', 'Pixel_10', '--boot', '--run', 'b', '--', 'true']);
  await until('the first call boots the tablet', () => m.tools.emus()['emulator-5554'] === 'Medium_Tablet');
  strangerOn(m, 5556); // the port the first call has recorded for the phone
  const second = m.dibs(['take', 'Pixel_10', '--boot', '--run', 'b']);
  await Promise.race([until('the second call starts the phone', () => Object.values(m.tools.emus()).includes('Pixel_10')), second]);
  process.kill(Number(readFileSync(join(m.tools.state, 'pid-emulator-5554.txt'), 'utf8'))); // the first call fails on the tablet
  expectExit(await first, 13);
  rmSync(join(m.tools.state, 'still-booting.txt')); // only now, so the phone was still booting when that call failed
  expectExit(await second, 0);
  assert.equal(calls(m, /^emulator -avd Pixel_10/).length, 1);
  assert.ok(Object.values(m.tools.emus()).includes('Pixel_10'));
  assert.deepEqual(json(await m.dibs(['list'])).leases.map((l: { resource: string }) => l.resource), ['Pixel_10']);
});

// Source: review of the same change; the failing call looked for boots of other calls before it gave its leases back, and missed a take
// that was still probing.
test('a call that is still probing when another call of its holder fails ends with its lease and boots its device', async () => {
  const m = processMachine();
  const probes = () => calls(m, /simctl list devices -j/).length;
  m.tools.set('fail-boot.txt');
  m.tools.set('hold.txt', 'simctl boot');
  const first = m.dibs(['take', SE, 'Pixel_10', '--boot', '--run', 'b']);
  await until('the first call boots the simulator', () => calls(m, /simctl boot /).length === 1);
  const before = probes();
  m.tools.set('hold.txt', 'simctl boot\nsimctl list devices -j');
  // A dibs run, because a plain take also probes for idle devices before its own probe. Its command ends after 30 s at the latest.
  const go = join(m.home, 'go.txt');
  const command = ['/bin/sh', '-c', 'i=0; while [ ! -e "$1" ] && [ $i -lt 300 ]; do sleep 0.1; i=$((i+1)); done', 'sh', go];
  const second = m.dibs(['run', '--take', 'Pixel_10', '--boot', '--run', 'b', '--', ...command]);
  await until('the second call probes', () => probes() === before + 1);
  m.tools.set('hold.txt', 'simctl list devices -j');
  // The probe holds no lock, so the first call fails and gives the shared lease back while the second still waits for its answer.
  expectExit(await first, 13);
  m.tools.set('hold.txt');
  await until('the second call has booted the phone', () => Object.values(m.tools.emus()).includes('Pixel_10'));
  assert.deepEqual(json(await m.dibs(['list'])).leases.map((l: { resource: string }) => l.resource), ['Pixel_10']);
  writeFileSync(go, '');
  expectExit(await second, 0);
});

// Source: the same review; the record of an emulator that could not be ended kept the lease with a boot nobody runs any more.
test('a take --boot that fails gives back the lease of a device another call of its holder failed to boot and could not end', async () => {
  const m = machine(LONG_BOOTS);
  m.tools.set('still-booting.txt');
  const first = m.dibs(['take', 'Medium_Tablet', 'Pixel_10', '--boot', '--run', 'b']);
  await m.until('the first call boots the tablet', () => m.tools.emus()['emulator-5554'] === 'Medium_Tablet');
  strangerOn(m, 5556); // the port the first call has recorded for the phone
  const second = m.dibs(['take', 'Pixel_10', '--boot', '--run', 'b']);
  const phone = () => Object.entries(m.tools.emus()).find(([, avd]) => avd === 'Pixel_10')?.[0];
  await Promise.race([m.until('the second call boots the phone', () => !!phone()), second]);
  const serial = phone();
  assert.ok(serial, 'the second call ended before it had booted the phone');
  // The phone's process dies and its serial answers with another AVD, so the boot fails and dibs does not kill what has the serial.
  m.tools.set(`name-of-${serial}.txt`, 'Someone_Elses_AVD');
  m.crash(m.emulator(serial));
  expectExit(await second, 13);
  assert.deepEqual(await holders(m), ['Medium_Tablet b', 'Pixel_10 b']); // the first call still boots, so the lease is left to it
  m.tools.set('name-of-emulator-5554.txt', 'Someone_Elses_AVD');
  rmSync(join(m.tools.state, 'still-booting.txt'));
  expectExit(await first, 13);
  assert.deepEqual(json(await m.dibs(['list'])).leases, []);
});

// Source: README, a call whose lease is gone exits 13. The lease ended while the last device booted, and the call printed it all the same.
for (const [call, args] of [
  ['take', ['take', SE, '--boot', '--run', 'a']],
  ['run', ['run', '--take', SE, '--boot', '--run', 'a', '--', 'sh', '-c', ': > "$HOME_OF_TEST/ran"']],
] as const) {
  test(`a ${call} --boot whose lease is given back while the device boots exits 13 and answers with no lease`, async () => {
    const m = call === 'run' ? processMachine() : machine();
    m.tools.set('hold.txt', 'simctl bootstatus');
    const booting = m.dibs([...args], { HOME_OF_TEST: m.home });
    await m.until('the boot', () => calls(m, /simctl bootstatus/).length === 1);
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

// Source: README, a failed boot shuts down what the call started. The owner also holds the emulator under the id it had before a rename: the
// record of the failed boot stayed under that id, and the next take waited boot_timeout_sec for a boot that nobody made.
test('a take --boot whose emulator fails to boot after its new id was given back leaves no boot to wait for under the old id', async () => {
  const inventory = (id: string) => withBudget(`pin: {${id}: Pixel_10}\n${LONG_BOOTS}`);
  const m = processMachine(inventory('phone'));
  expectExit(await m.dibs(['take', 'phone', '--run', 'a']), 0);
  writeFileSync(join(m.home, 'inventory.yaml'), inventory('second'));
  m.tools.set('hold.txt', 'emulator -avd');
  const booting = m.dibs(['take', 'second', '--boot', '--run', 'a']);
  await until('the emulator starts', () => calls(m, /^emulator -avd/).length === 1);
  expectExit(await m.dibs(['give', 'second', '--run', 'a']), 0);
  m.tools.set('fail-emulator.txt');
  m.tools.set('hold.txt');
  expectExit(await booting, 13);
  rmSync(join(m.tools.state, 'fail-emulator.txt'));
  strangerOn(m, 5554); // where the next take would wait for the boot that failed
  expectExit(await m.dibs(['take', 'second', '--boot', '--run', 'a']), 0);
  assert.equal(calls(m, /^emulator -avd/).length, 2);
});

// Source: README, after a shutdown that failed the next reap tries again. The owner also holds the simulator under the id it had before a
// rename: the record of the failed boot got that id, and reap left the simulator running for as long as that lease stood.
for (const [when, given] of [
  ['', null],
  [' after its new id was given back', []],
  [' after its new id was given back --keep-booted', ['--keep-booted']],
] as const) {
  test(`a simulator held under its old id that fails to boot under its new one${when}, and then to shut down, is ended by the next reap`, async () => {
    const m = machine(`pin: {phone: ${SE}}\n`);
    expectExit(await m.dibs(['take', 'phone', '--run', 'a']), 0);
    writeFileSync(join(m.home, 'inventory.yaml'), withBudget(`pin: {second: ${SE}}\n`));
    m.tools.set('hold.txt', 'simctl bootstatus');
    m.tools.set('fail-bootstatus.txt');
    m.tools.set('shutdown-already.txt', '1'); // not 164: simctl failed, and the simulator runs on
    const booting = m.dibs(['take', 'second', '--boot', '--run', 'a']);
    await m.until('the boot', () => calls(m, /simctl bootstatus/).length === 1);
    if (given) expectExit(await m.dibs(['give', 'second', '--run', 'a', ...given]), 0);
    m.tools.set('hold.txt');
    expectExit(await booting, 13);
    assert.deepEqual(m.tools.booted(), [SE]);
    rmSync(join(m.tools.state, 'shutdown-already.txt'));
    expectExit(await m.dibs(['reap']), 0);
    assert.deepEqual(m.tools.booted(), []);
    assert.deepEqual(await holders(m), ['phone a']);
  });
}

// Source: a failed take --boot gave a running device back and started its idle time only after its shutdowns; a kill in between left it for good.
test('a failed take --boot starts the idle time of a running device as it gives it back, before it shuts anything down', async (t) => {
  const m = processMachine();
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

// Source: README, a failed boot shuts down what the call started. A plain give during the boot drops the record before the boot is over:
// `simctl bootstatus -b` then boots the simulator again, and an emulator adb does not know yet goes on starting.
test('a take --boot whose simulator is given back while it boots leaves nothing running', async () => {
  const m = machine();
  m.tools.set('hold.txt', 'simctl bootstatus');
  const booting = m.dibs(['take', SE, '--boot', '--run', 'a']);
  await m.until('the boot', () => calls(m, /simctl bootstatus/).length === 1);
  expectExit(await m.dibs(['give', '--run', 'a']), 0);
  m.tools.set('hold.txt');
  expectExit(await booting, 13);
  assert.deepEqual(m.tools.booted(), []);
  assert.deepEqual(await holders(m), []);
});

// Source: a call that found the lease of the next owner only by name leased the simulator to itself and shut it down under that owner.
test('a take --boot whose simulator is given back while it boots leaves it to an owner that has it under a new name', async () => {
  const m = machine(`pin: {phone: ${SE}}\n`);
  m.tools.set('hold.txt', 'simctl bootstatus');
  const booting = m.dibs(['take', 'phone', '--boot', '--run', 'a']);
  await m.until('the boot', () => calls(m, /simctl bootstatus/).length === 1);
  expectExit(await m.dibs(['give', '--run', 'a']), 0);
  writeFileSync(join(m.home, 'inventory.yaml'), withBudget(`pin: {second: ${SE}}\n`));
  expectExit(await m.dibs(['take', 'second', '--run', 'b']), 0);
  m.tools.set('hold.txt');
  expectExit(await booting, 13);
  assert.equal(calls(m, /simctl shutdown/).length, 1); // the one of the give
  assert.deepEqual(m.tools.booted(), [SE]);
  assert.deepEqual(await holders(m), ['second b']);
});

test('a take --boot whose emulator is given back before adb knows it leaves nothing running', async () => {
  const m = machine();
  m.tools.set('hold-listing.txt');
  const booting = m.dibs(['take', 'Pixel_10', '--boot', '--run', 'a']);
  await m.until('the emulator starts', () => existsSync(join(m.tools.state, 'pid-emulator-5554.txt')));
  const pid = m.emulator();
  expectExit(await m.dibs(['give', '--run', 'a']), 0);
  rmSync(join(m.tools.state, 'hold-listing.txt'));
  expectExit(await booting, 13);
  assert.equal(m.alive(pid), false);
  assert.deepEqual(await holders(m), []);
});

// Source: README, a failed boot gives back what it leased. A write that fails stands for a registry that stayed locked at the check
// after the boots: a real lock would have to be let go between two waits whose length SQLite does not measure by the clock.
for (const [call, args] of [
  ['take', ['take', SE, '--boot', '--run', 'a']],
  ['run', ['run', '--take', SE, '--boot', '--run', 'a', '--', 'true']],
] as const) {
  test(`a ${call} --boot whose closing check fails in the registry shuts the device down and gives it back`, async () => {
    const m = call === 'run' ? processMachine() : machine();
    m.tools.set('hold.txt', 'simctl bootstatus');
    const booting = m.dibs([...args]);
    await m.until('the boot', () => calls(m, /simctl bootstatus/).length === 1);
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
