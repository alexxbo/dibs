// Intent: a device stays leased until dibs has shut it down, and the next take boots it again.
// The tools are stateful stand-ins (stubLifecycle): no test boots a real simulator or emulator.
import assert from 'node:assert/strict';
import { existsSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { openRegistry } from '../src/registry.ts';
import { errorJson, expectExit, json, until } from './helpers.ts';
import { SE, ageIdle, calls, emulatorSteps, machine } from './machine.ts';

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
