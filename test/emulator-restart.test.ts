// Intent: an emulator its last holder left running is ended and booted again for the next `take --boot`, once, whatever other calls of the
// old and the new holder do meanwhile.
// The tools are stateful stand-ins (stubLifecycle): no test boots a real simulator or emulator.
// Most cases drive the boot module on a controlled clock (controlled.ts). Those that need a process start dibs itself (`processMachine`):
// a stand-in that a test rewrites or holds while dibs waits for it synchronously.
import assert from 'node:assert/strict';
import { readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { RESTART_DUE } from '../src/lifecycle.ts';
import { openRegistry } from '../src/registry.ts';
import { machine } from './controlled.ts';
import { clocked, doomedWorktree, errorJson, expectExit, json, until } from './helpers.ts';
import { LONG_BOOTS, SE, calls, emulatorSteps, holders, leftRunning, machine as processMachine, strangerOn, type Booting } from './machine.ts';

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
  const m = processMachine();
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
  await m.until('the first emulator is listed', () => 'emulator-5554' in m.tools.emus());
  owner.remove();
  const b = m.dibs(['take', 'Pixel_10', '--boot', '--run', 'b']);
  await m.until('the restart', () => emulatorSteps(m).length === 3);
  expectExit(await a, 13);
  rmSync(join(m.tools.state, 'still-booting.txt'));
  expectExit(await b, 0);
  assert.deepEqual(m.tools.emus(), { 'emulator-5554': 'Pixel_10' });
  assert.deepEqual(json(await m.dibs(['give', '--run', 'b'])).shutdown, [{ resource: 'Pixel_10', ok: true }]); // still accounted for
});

const portWaiters = (m: Booting) => new Set(readFileSync(join(m.tools.state, 'lsof-callers.txt'), 'utf8').trim().split('\n')).size;

// Starts a take --boot that restarts the left-running phone and answers once it has ended the old emulator and waits for its port, which that
// emulator keeps. Its limit for that wait passes only while the test waits.
const waitingForPort = async (m: ReturnType<typeof machine>, args: string[]) => {
  m.tools.set('listening.txt', '5554\n');
  const ended = m.dibs(args);
  const restarting = openRegistry(m.home).prepare("SELECT 1 FROM booted WHERE key = 'Pixel_10' AND due = ?");
  await m.until('the first call has ended the old emulator and waits for its port', () => !('emulator-5554' in m.tools.emus()) && !!restarting.get(RESTART_DUE));
  return { ended };
};
// Starts a take --boot that restarts the left-running phone and answers once it has ended the old emulator and waits for its port, which that
// emulator keeps. Its limit for that wait does not run out before `startClock`.
const processWaitingForPort = async (m: ReturnType<typeof processMachine>, t: TestContext, args: string[]) => {
  m.tools.set('listening.txt', '5554\n');
  const call = clocked(m.home, args, { env: m.tools.env });
  // A call that gives up on the old emulator changes this mark, and its cleanup then ends the emulator all the same.
  const restarting = openRegistry(m.home).prepare("SELECT 1 FROM booted WHERE key = 'Pixel_10' AND due = ?");
  const waits = until('the first call has ended the old emulator and waits for its port', () => !('emulator-5554' in m.tools.emus()) && !!restarting.get(RESTART_DUE));
  await Promise.race([waits, call.ended.then((r) => assert.fail(`the first call ended before it waited for the port: exit ${r.code} ${r.stderr}`))]);
  call.stopClock();
  t.after(call.startClock);
  return call;
};
const leasedBy = (m: Booting, run: string) => {
  const leased = openRegistry(m.home).prepare('SELECT 1 FROM leases WHERE owner_id = ?');
  return () => !!leased.get(run);
};

// How a take --boot loses its leases to a later call while it still runs. Source of the second way: a caller that cancelled a slow take and
// tried again under the same owner; the first call's failure deleted the lease the second had just printed.
const LOST = [
  {
    how: 'whose owner is gone',
    first: (m: Booting) => ['--checkout', doomedWorktree(m.home).path],
    between: async (m: Booting) => rmSync(join(m.home, 'gone worktree'), { recursive: true }),
  },
  {
    how: 'whose owner gave the devices back and took them again',
    first: () => ['--run', 'b'],
    between: async (m: Booting) => expectExit(await m.dibs(['give', '--run', 'b', '--keep-booted']), 0),
  },
];

for (const lost of LOST) {
  // Source: a failed release run; the first call failed before the next holder had claimed the restart, and its cleanup deleted that holder's
  // row. Its review found that the same cleanup shut down a simulator leased together with the emulator.
  test(`a take --boot ${lost.how} and that fails before the next holder has restarted the emulator ends none of the devices that holder leased`, async () => {
    const m = machine();
    m.tools.set('still-booting.txt');
    const a = m.dibs(['take', SE, 'Pixel_10', '--boot', ...lost.first(m)]);
    await m.until('the first emulator is listed', () => 'emulator-5554' in m.tools.emus());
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
    const m = machine(LONG_BOOTS);
    await leftRunning(m);
    const devices = ['Pixel_10', 'Medium_Tablet', SE];
    const a = await waitingForPort(m, ['take', ...devices, '--boot', ...lost.first(m)]);
    strangerOn(m, 5556); // the port the first call has recorded for the tablet
    await lost.between(m);
    const b = m.dibs(['take', ...devices, '--boot', '--run', 'b']);
    await Promise.race([m.until('the next holder has leased the devices', leasedBy(m, 'b')), b]);
    expectExit(await a.ended, 13);
    assert.match(errorJson(await a.ended).message, /its lease is gone/); // not a time-out on the port it still waits for
    assert.deepEqual(m.tools.emus(), { 'emulator-5556': 'Someone_Elses_AVD' });
    assert.deepEqual(calls(m, /simctl boot /), []);
    m.tools.set('listening.txt', '5556\n');
    expectExit(await b, 0);
    assert.deepEqual(m.tools.emus(), { 'emulator-5554': 'Pixel_10', 'emulator-5556': 'Someone_Elses_AVD', 'emulator-5558': 'Medium_Tablet' });
    assert.equal(calls(m, /^emulator -avd Medium_Tablet/).length, 1);
    assert.deepEqual(m.tools.booted(), [SE]);
    assert.deepEqual(await holders(m), [`${SE} b`, 'Medium_Tablet b', 'Pixel_10 b']);
  });
}

// Starts a take that has reaped, which sweeps the lease of a dead owner, and that leases nothing until `release`.
const nextTake = async (m: Booting, device: string) => {
  // Discovery asks only the platform of the device.
  const listing = device === SE ? 'simctl list -j' : 'emulator -list-avds';
  const discoveries = () => calls(m, new RegExp(`${listing}$`)).length;
  const before = discoveries();
  m.tools.set('hold.txt', listing);
  const ended = m.dibs(['take', device, '--boot', '--run', 'b']);
  await until('the next take asks which devices there are', () => discoveries() === before + 1);
  return { ended, release: () => m.tools.set('hold.txt') };
};

// Source: the test above failed under load. The first call stopped as soon as the next holder's reap had swept its lease, and dropped the
// records of its devices: the next holder was refused a simulator that was still shutting down, with exit 6, or started an emulator on
// another port while the old one of the same AVD was still ending.
test('a take --boot whose owner is gone and that stops before the next holder has leased its simulator leaves it running for that holder', async () => {
  const m = processMachine();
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

test('a take --boot whose owner is gone and that stops before the next holder has leased its left-running emulator leaves the restart to that holder', async (t) => {
  const m = processMachine();
  await leftRunning(m);
  const owner = doomedWorktree(m.home);
  const a = await processWaitingForPort(m, t, ['take', 'Pixel_10', '--boot', '--checkout', owner.path]);
  owner.remove();
  const b = await nextTake(m, 'Pixel_10');
  a.startClock();
  expectExit(await a.ended, 13);
  assert.match(errorJson(await a.ended).message, /its lease is gone/); // not a time-out on the port it still waits for
  b.release();
  // Not once it has asked for the port: a holder that has lost the record of the old emulator asks too, to find another port for the new one.
  await until('the next holder has leased the phone', leasedBy(m, 'b'));
  m.tools.set('listening.txt');
  expectExit(await b.ended, 0);
  assert.deepEqual(m.tools.emus(), { 'emulator-5554': 'Pixel_10' });
});

// Source: the same window, for the rule that the next take boots a device whose boot has failed.
test('a take --boot whose owner is gone and whose emulator fails to boot before the next holder has leased it leaves no boot to wait for', async () => {
  const m = processMachine(LONG_BOOTS);
  m.tools.set('still-booting.txt');
  const owner = doomedWorktree(m.home);
  const a = m.dibs(['take', 'Pixel_10', '--boot', '--checkout', owner.path]);
  await until('the first call boots the phone', () => 'emulator-5554' in m.tools.emus());
  owner.remove();
  const b = await nextTake(m, 'Pixel_10');
  process.kill(Number(readFileSync(join(m.tools.state, 'pid-emulator-5554.txt'), 'utf8')));
  strangerOn(m, 5554); // where the next holder would wait for the boot that failed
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
  await m.until('both calls wait for the port', () => portWaiters(m) === before + 2);
  m.tools.set('listening.txt');
  for (const r of await Promise.all(calls)) {
    expectExit(r, 0);
    assert.deepEqual(json(r).booted, [{ resource: 'Pixel_10', platform: 'android', serial: 'emulator-5554' }]);
  }
  assert.match(emulatorSteps(m).join(), /^start(,kill)+,start$/); // a call that saw the emulator run before the other call's kill sends a kill too
  assert.deepEqual(json(await m.dibs(['give', '--run', 'b'])).shutdown, [{ resource: 'Pixel_10', ok: true }]);
});

// Source: two overlapping calls on a real emulator; the second met the old one while it was ending and exited 8.
test('a second take --boot of one holder that arrives while the left-running emulator is ending waits for the new one', async () => {
  // Listed, so dibs skips discovery, for the reason in the test above. A process: dibs asks adb for the name of an ending emulator synchronously.
  const m = processMachine('devices: [{id: Pixel_10, platform: android, type: sim, avd: Pixel_10}]\n');
  await leftRunning(m);
  m.tools.set('slow-end.txt', '2000');
  const take = () => m.dibs(['take', 'Pixel_10', '--boot', '--run', 'b']);
  const first = take();
  await until('the first call ended the old emulator', () => emulatorSteps(m).includes('kill'));
  for (const r of await Promise.all([first, take()])) {
    expectExit(r, 0);
    assert.deepEqual(json(r).booted, [{ resource: 'Pixel_10', platform: 'android', serial: 'emulator-5554' }]);
  }
  assert.match(emulatorSteps(m).join(), /^start(,kill)+,start$/); // a call that saw the emulator run before the other call's kill sends a kill too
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
  await m.until('the call waits for the port', () => portWaiters(m) === before + 1);
  // The other call has claimed the boot; its emulator answers the first call with a wrong name, so that one fails at once.
  m.tools.set('emus.json', JSON.stringify({ 'emulator-5554': 'Someone_Elses_AVD' }));
  const db = openRegistry(m.home);
  db.prepare('UPDATE booted SET due = 0, booted_at = ?').run(new Date(m.now()).toISOString());
  db.prepare('INSERT INTO open_calls SELECT resource, ?, since, gives FROM open_calls').run(`${process.pid}:`); // a process that runs
  db.close();
  expectExit(await first, 13);
  assert.deepEqual(json(await m.dibs(['list'])).leases.map((l: { resource: string }) => l.resource), ['Pixel_10']);
  assert.deepEqual(emulatorSteps(m), ['start', 'kill']);
});
