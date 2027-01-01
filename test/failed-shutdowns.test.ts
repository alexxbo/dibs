// Intent: when a `take --boot` of a device its owner already holds fails and the shutdown fails too, the next call that may end a device tries
// the shutdown again, or the next `take --boot` boots the device. No `take --boot` answers with a device whose boot failed.
// Source: a held simulator whose boot and shutdown had failed was skipped by reap, and the next `take --boot` exited 0 with it, unbooted.
// The tools are stateful stand-ins (stubLifecycle): no test boots a real simulator or emulator. The cases on the machine of controlled.ts
// drive the boot module on its clock; processMachine() starts dibs, for a signal, dibs run, doctor, a held shutdown and an emulator whose
// dibs is killed.
import assert from 'node:assert/strict';
import type { ChildProcess } from 'node:child_process';
import { existsSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { openRegistry } from '../src/registry.ts';
import { machine } from './controlled.ts';
import { bothWaitFor, cli, cliPath, errorJson, expectExit, json, until, untilWritten } from './helpers.ts';
import { LONG_BOOTS, PRO_MAX, SE, calls, emulatorSteps, holders, machine as processMachine, withBudget, type Booting } from './machine.ts';

type Machine = ReturnType<typeof processMachine>;
const BOOTED = [{ resource: SE, platform: 'ios', serial: null }];
const steps = (m: Booting) => calls(m, /simctl (boot|shutdown) /).map((l) => l.split(' ')[2]);
const shutdowns = (m: Booting) => steps(m).filter((s) => s === 'shutdown').length;
const off = (m: Booting, ...files: string[]) => { for (const f of files) rmSync(join(m.tools.state, f), { force: true }); };
const dueOf = (m: Booting) => {
  const db = openRegistry(m.home);
  const row = db.prepare('SELECT due FROM booted').get() as { due: number } | undefined;
  db.close();
  return row?.due;
};

// `simctl shutdown` answers 1 and changes nothing. The record is then moved back past limits.boot_timeout_sec (300 by default): a retry before
// that waits for the boot anyway, and only a later one took the simulator for booted.
const failBoth = async (m: Booting, ...call: string[]) => {
  m.tools.set('fail-bootstatus.txt');
  m.tools.set('shutdown-already.txt', '1');
  expectExit(await m.dibs(call), 13);
  assert.deepEqual(m.tools.booted(), [SE]);
  ageBoot(m);
};
const ageBoot = (m: Booting) => {
  const db = openRegistry(m.home);
  db.prepare('UPDATE booted SET booted_at = ?').run(new Date(Date.now() - 301_000).toISOString());
  db.close();
};
const shutdownFailed = async <M extends Booting>(m: M, held = true): Promise<M> => {
  if (held) expectExit(await m.dibs(['take', SE, '--run', 'a']), 0);
  await failBoth(m, 'take', SE, '--boot', '--run', 'a');
  assert.deepEqual(await holders(m), held ? [`${SE} a`] : []);
  return m;
};
// An emulator that a dibs has started ends by its process, so its shutdown fails only in a call that waited for the boot of another one.
// The boot of the second call fails by the name its emulator answers with.
const emulatorLeftUp = async (): Promise<Machine> => {
  const m = processMachine(LONG_BOOTS);
  expectExit(await m.dibs(['take', 'Pixel_10', '--run', 'a']), 0);
  m.tools.set('still-booting.txt');
  let starter!: ChildProcess;
  const first = cli(m.home, ['take', 'Pixel_10', '--boot', '--run', 'a'], { env: m.tools.env, spawned: (p) => (starter = p) });
  await until('the emulator starts', () => 'emulator-5554' in m.tools.emus());
  const second = m.dibs(['take', 'Pixel_10', '--boot', '--run', 'a']);
  await Promise.race([bothWaitFor(m, 'Pixel_10'), second]); // one that ends without joining must fail the test now, not when the first gives up
  starter.kill('SIGKILL');
  await first;
  m.tools.set('name-of-emulator-5554.txt', 'Someone_Elses_AVD'); // so dibs may not kill it by its serial either
  off(m, 'still-booting.txt');
  expectExit(await second, 13);
  assert.deepEqual([dueOf(m), m.tools.emus()], [1, { 'emulator-5554': 'Pixel_10' }]);
  off(m, 'name-of-emulator-5554.txt');
  return m;
};
// A command of a dibs run that waits for the file, 60 s at the longest.
const waitFor = (file: string) => ['/bin/sh', '-c', 'i=0; while [ ! -e "$1" ] && [ $i -lt 600 ]; do sleep 0.1; i=$((i+1)); done', 'sh', file];

test('after a boot and a shutdown that both failed', { concurrency: true }, async (t) => {
  await Promise.all([
    // Source of the answers: README, reap prints the devices it shut down, and give adds them when it shut down a device.
    ...([
      ['reap', ['reap'], true, [{ resource: SE, ok: true }]],
      ['take of another owner', ['take', 'port', '--run', 'b'], true, undefined],
      ['doctor', ['doctor'], true, undefined],
      ['give of its holder', ['give', '--run', 'a'], false, [{ resource: SE, ok: true }]],
      ['give of another lease of its holder', ['give', PRO_MAX, '--run', 'a'], true, undefined],
    ] as const).map(([what, next, kept, answer]) => t.test(`the next ${what} shuts the simulator down, and its holder ${kept ? 'keeps' : 'gives back'} the lease`, async () => {
      const m = await shutdownFailed(what === 'doctor' ? processMachine() : machine());
      if (next.some((w) => w === PRO_MAX)) expectExit(await m.dibs(['take', PRO_MAX, '--run', 'a']), 0);
      off(m, 'shutdown-already.txt');
      const r = await m.dibs([...next]);
      expectExit(r, 0);
      assert.deepEqual(json(r).shutdown, answer);
      assert.deepEqual(m.tools.booted(), []);
      assert.equal((await holders(m)).includes(`${SE} a`), kept);
    })),

    // Source: README, give takes the serial of a leased emulator. Here only adb and the record of the boot knew which lease that is, and the
    // emulator was already down when give looked for it: exit 9, and the lease stayed.
    t.test('the next give of its holder that names an emulator by its serial ends the emulator and the lease', async () => {
      const m = await emulatorLeftUp();
      const r = await m.dibs(['give', 'emulator-5554', '--run', 'a']);
      expectExit(r, 0);
      assert.deepEqual(json(r).shutdown, [{ resource: 'Pixel_10', ok: true }]);
      assert.deepEqual(m.tools.emus(), {});
      assert.deepEqual(await holders(m), []);
    }),

    // Source: README, a shutdown that failed exits 8. The give has tried it twice by then.
    t.test('a give of its holder that cannot shut the simulator down either lists it once and exits 8', async () => {
      const m = await shutdownFailed(machine());
      const r = await m.dibs(['give', '--run', 'a']);
      expectExit(r, 8);
      assert.deepEqual(json(r).shutdown.map((s: { resource: string; ok: boolean }) => [s.resource, s.ok]), [[SE, false]]);
      assert.deepEqual(await holders(m), []);
    }),

    // Source: README, a shutdown names a device by its udid when its lease held more than one booted device. The id moved while it was leased.
    ...([
      ['reap', ['reap'], [{ resource: SE, ok: true }], [PRO_MAX]],
      ['give', ['give', '--run', 'a'], [{ resource: SE, ok: true }, { resource: 'phone', ok: true }], []],
    ] as const).map(([what, next, answer, booted]) => t.test(`the next ${what} tells the simulator from the other one of the same lease`, async () => {
      const m = machine(`pin: {phone: ${SE}}\n`);
      expectExit(await m.dibs(['take', 'phone', '--run', 'a']), 0);
      await failBoth(m, 'take', 'phone', '--boot', '--run', 'a');
      off(m, 'fail-bootstatus.txt');
      writeFileSync(join(m.home, 'inventory.yaml'), withBudget(`pin: {phone: ${PRO_MAX}}\n`));
      expectExit(await m.dibs(['take', 'phone', '--boot', '--run', 'a']), 0);
      assert.deepEqual(m.tools.booted(), [SE, PRO_MAX]);
      off(m, 'shutdown-already.txt');
      assert.deepEqual(json(await m.dibs([...next])).shutdown, answer);
      assert.deepEqual(m.tools.booted(), booted);
    })),

    t.test('the next take --boot of its holder boots the simulator again', async () => {
      const m = await shutdownFailed(machine());
      off(m, 'shutdown-already.txt', 'fail-bootstatus.txt');
      const r = await m.dibs(['take', SE, '--boot', '--run', 'a']);
      expectExit(r, 0);
      assert.deepEqual(json(r).booted, BOOTED);
      assert.equal(steps(m).filter((s) => s === 'boot').length, 2);
    }),

    ...([
      ['its holder', true, 'a'],
      ['the next holder', false, 'b'],
    ] as const).map(([who, held, run]) => t.test(`while the shutdown goes on failing, a take --boot of ${who} exits 13, and 0 only once the simulator has booted`, async () => {
      const m = await shutdownFailed(machine(), held);
      expectExit(await m.dibs(['take', SE, '--boot', '--run', run]), 13);
      off(m, 'fail-bootstatus.txt');
      const r = await m.dibs(['take', SE, '--boot', '--run', run]);
      expectExit(r, 0);
      assert.deepEqual(json(r).booted, BOOTED);
      assert.equal(steps(m).filter((s) => s === 'boot').length, 1);
      const again = await m.dibs(['take', SE, '--boot', '--run', run]);
      expectExit(again, 0);
      assert.deepEqual(json(again).booted, []); // from here on a device like any other that runs
    })),

    t.test('the simulator is busy for its holder while a reap shuts it down, and no second reap does the same', async (t) => {
      const m = await shutdownFailed(processMachine());
      off(m, 'shutdown-already.txt', 'fail-bootstatus.txt');
      m.tools.set('hold-shutdown.txt');
      const release = () => off(m, 'hold-shutdown.txt');
      t.after(release);
      const before = shutdowns(m);
      const ending = m.dibs(['reap']);
      await until('the shutdown began', () => shutdowns(m) === before + 1);
      const plain = await m.dibs(['take', SE, '--boot', '--run', 'a']);
      expectExit(plain, 2);
      assert.match(errorJson(plain).message, /is being shut down/);
      assert.deepEqual(json(await m.dibs(['reap'])).shutdown, []);
      const waiting = m.dibs(['take', SE, '--boot', '--wait', '30', '--run', 'a']);
      release();
      assert.deepEqual(json(await ending).shutdown, [{ resource: SE, ok: true }]);
      const r = await waiting;
      expectExit(r, 0);
      assert.deepEqual(json(r).booted, BOOTED);
      assert.deepEqual(m.tools.booted(), [SE]);
      assert.equal(shutdowns(m), before + 1);
    }),

    ...([
      ['a take without --boot', 'take', true],
      ['an adopt', 'adopt', true],
      ['an adopt after the failed call gave its lease back', 'adopt', false],
    ] as const).map(([what, verb, held]) => t.test(`a simulator its holder got as it runs, by ${what}, is not reaped, and the next take --boot still waits until it has booted`, async () => {
      const m = await shutdownFailed(machine(), held);
      expectExit(await m.dibs([verb, SE, '--run', 'a']), 0);
      off(m, 'shutdown-already.txt', 'fail-bootstatus.txt');
      assert.deepEqual(json(await m.dibs(['reap'])).shutdown, []);
      const r = await m.dibs(['take', SE, '--boot', '--run', 'a']);
      expectExit(r, 0);
      assert.deepEqual(json(r).booted, BOOTED);
      assert.deepEqual(m.tools.booted(), [SE]);
    })),

    t.test('Ctrl-C to a take --boot that waits for such a simulator leaves it to its holder as it runs', async () => {
      const m = await shutdownFailed(processMachine());
      expectExit(await m.dibs(['adopt', SE, '--run', 'a']), 0);
      off(m, 'shutdown-already.txt', 'fail-bootstatus.txt');
      m.tools.set('hang-bootstatus.txt');
      const asked = () => calls(m, /simctl bootstatus/).length;
      const before = asked();
      let child!: ChildProcess;
      const waiting = cli(m.home, ['take', SE, '--boot', '--run', 'a'], { env: m.tools.env, spawned: (p) => (child = p) });
      await until('simctl waits', () => asked() === before + 1);
      child.kill('SIGINT');
      expectExit(await waiting, 130);
      assert.deepEqual(m.tools.booted(), [SE]);
      assert.deepEqual(await holders(m), [`${SE} a`]);
    }),

    // Source: README, a call that fails leaves the devices that a second call of its owner got. The bootstatus of the first is held until then.
    ...(['take', 'adopt'] as const).map((verb) => t.test(`a take --boot that waits for such a simulator in vain leaves it to its holder, whom dibs ${verb} answered meanwhile`, async () => {
      const m = await shutdownFailed(machine());
      const asked = () => calls(m, /simctl bootstatus/).length;
      const before = asked();
      m.tools.set('hold.txt', 'simctl bootstatus');
      const waiting = m.dibs(['take', SE, '--boot', '--run', 'a']);
      await m.until('simctl waits', () => asked() === before + 1);
      expectExit(await m.dibs([verb, SE, '--run', 'a']), 0);
      off(m, 'shutdown-already.txt', 'hold.txt');
      expectExit(await waiting, 13);
      assert.deepEqual(m.tools.booted(), [SE]);
      assert.deepEqual(await holders(m), [`${SE} a`]);
      off(m, 'fail-bootstatus.txt');
      const r = await m.dibs(['take', SE, '--boot', '--run', 'a']);
      expectExit(r, 0);
      assert.deepEqual(json(r).booted, BOOTED); // it had not counted as booted
    })),

    // Source: README, a call that fails leaves alone what another call of its owner uses. A run around the call waits for that call.
    t.test('a take --boot that waits for such a simulator in vain ends it from inside a dibs run of its holder, not from beside one', async (t) => {
      const m = processMachine();
      const go = join(m.home, 'go.txt');
      t.after(() => writeFileSync(go, ''));
      const ready = join(m.home, 'ready.txt');
      const nested = `"$NODE" "$CLI" take ${SE} --boot --run a; [ $? = 13 ] && "$NODE" "$CLI" adopt ${SE} --run a && : > "$READY" && ${untilWritten('$GO')}; "$NODE" "$CLI" take ${SE} --boot --run a; [ $? = 13 ]`;
      expectExit(await m.dibs(['take', SE, '--run', 'a']), 0); // so the end of the run leaves the lease and the simulator
      m.tools.set('fail-bootstatus.txt');
      m.tools.set('shutdown-already.txt', '1');
      const run = m.dibs(['run', '--take', SE, '--run', 'a', '--', '/bin/sh', '-c', nested], { NODE: process.execPath, CLI: cliPath, GO: go, READY: ready });
      await until('the command has adopted the simulator', () => existsSync(ready));
      ageBoot(m);
      off(m, 'shutdown-already.txt');
      expectExit(await m.dibs(['take', SE, '--boot', '--run', 'a']), 13);
      assert.deepEqual(m.tools.booted(), [SE]);
      writeFileSync(go, '');
      expectExit(await run, 0);
      assert.deepEqual(m.tools.booted(), []);
      assert.deepEqual(await holders(m), [`${SE} a`]);
    }),

    t.test('a dibs run that ends while a reap shuts its simulator down leaves no lease', async (t) => {
      const m = processMachine();
      const go = join(m.home, 'go.txt');
      t.after(() => writeFileSync(go, ''));
      const run = m.dibs(['run', '--take', SE, '--run', 'a', '--', ...waitFor(go)]);
      await until('the run has its lease', () => {
        const db = openRegistry(m.home);
        const row = db.prepare("SELECT 1 FROM open_calls WHERE since = 'run'").get();
        db.close();
        return !!row;
      });
      await failBoth(m, 'take', SE, '--boot', '--run', 'a');
      off(m, 'shutdown-already.txt');
      m.tools.set('hold-shutdown.txt');
      const release = () => off(m, 'hold-shutdown.txt');
      t.after(release);
      const before = shutdowns(m);
      const ending = m.dibs(['reap']);
      await until('the shutdown began', () => shutdowns(m) === before + 1);
      writeFileSync(go, '');
      expectExit(await run, 0);
      assert.deepEqual(await holders(m), [`${SE} a`]);
      release();
      expectExit(await ending, 0);
      assert.deepEqual(await holders(m), []);
      assert.deepEqual(m.tools.booted(), []);
    }),

    // The take below goes on for a minute after a reap whose end the locked registry refused: the holder must not wait for that take.
    t.test('a take that could not record the end of the shutdown leaves the simulator free for its holder while it waits on', async (t) => {
      const m = await shutdownFailed(processMachine());
      off(m, 'shutdown-already.txt', 'fail-bootstatus.txt');
      m.tools.set('hold-shutdown.txt');
      t.after(() => off(m, 'hold-shutdown.txt'));
      const before = shutdowns(m);
      let child!: ChildProcess;
      const waiting = cli(m.home, ['take', SE, '--wait', '60', '--run', 'b'], { env: m.tools.env, spawned: (p) => (child = p) });
      await until('the shutdown began', () => shutdowns(m) === before + 1);
      const db = new DatabaseSync(join(m.home, 'leases.db'));
      db.exec('BEGIN IMMEDIATE');
      off(m, 'hold-shutdown.txt');
      await until('the simulator is down', () => m.tools.booted().length === 0);
      await new Promise((res) => setTimeout(res, 17_000)); // one wait for the lock takes 15 s
      db.exec('ROLLBACK');
      db.close();
      const r = await m.dibs(['take', SE, '--boot', '--wait', '20', '--run', 'a']);
      expectExit(r, 0);
      assert.deepEqual(json(r).booted, BOOTED);
      assert.equal(child.exitCode, null); // it still waits
      child.kill();
      await waiting;
    }),

    t.test('the next reap ends an emulator too, and the next take --boot starts it again', async () => {
      const m = await emulatorLeftUp();
      assert.deepEqual(json(await m.dibs(['reap'])).shutdown, [{ resource: 'Pixel_10', ok: true }]);
      const r = await m.dibs(['take', 'Pixel_10', '--boot', '--run', 'a']);
      expectExit(r, 0);
      assert.deepEqual(json(r).booted, [{ resource: 'Pixel_10', platform: 'android', serial: 'emulator-5554' }]);
      assert.equal(emulatorSteps(m).filter((s) => s === 'start').length, 2);
    }),
  ]);
});
