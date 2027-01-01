// Intent: a `take --boot` never answers with a device whose boot no dibs call has seen finish, and dibs does not shut down one that has booted
// or that its owner uses.
// Source: a `take --boot` of a held simulator got SIGKILL during the boot, the retry exited 13, and the `take --boot` after that exited 0 with
// the simulator, unbooted. The same came after a boot that failed while its owner had got the device by another call.
// The tools are stateful stand-ins (stubLifecycle): no test boots a real simulator or emulator.
// Most cases drive the boot module on a controlled clock (controlled.ts). Those that need a process start dibs itself (`processMachine`):
// a `dibs run`, and a dibs that a stand-in kills from within a tool call.
import assert from 'node:assert/strict';
import { existsSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { openRegistry } from '../src/registry.ts';
import { machine } from './controlled.ts';
import { expectExit, json, until } from './helpers.ts';
import { SE, calls, emulatorSteps, holders, leftRunning, machine as processMachine, withBudget, type Booting } from './machine.ts';

type Machine = ReturnType<typeof machine>;
// What `killedBoot` and the helpers around it need of either machine.
type Either = Booting & Pick<Machine, 'until'>;
const BOOTED = [{ resource: SE, platform: 'ios', serial: null }];
const EMULATOR = [{ resource: 'Pixel_10', platform: 'android', serial: 'emulator-5554' }];
const count = (m: Booting, re: RegExp) => calls(m, re).length;
const off = (m: Booting, ...files: string[]) => { for (const f of files) rmSync(join(m.tools.state, f), { force: true }); };
const registry = <T>(m: Booting, use: (db: ReturnType<typeof openRegistry>) => T): T => {
  const db = openRegistry(m.home);
  try {
    return use(db);
  } finally {
    db.close();
  }
};
// Past limits.boot_timeout_sec, 300 by default: before that, a retry waits for any boot.
const age = (m: Booting) => registry(m, (db) => db.prepare('UPDATE booted SET booted_at = ?').run(new Date(Date.now() - 301_000).toISOString()));

// A take --boot of run a that gets SIGKILL once `started`, while the device still boots.
const killedBoot = async (m: Machine, id: string, started: () => boolean) => {
  const first = m.start(['take', id, '--boot', '--run', 'a']);
  await m.until('the boot goes on', started);
  await first.signal('SIGKILL');
};
const killedProcessBoot = async (m: ReturnType<typeof processMachine>, id: string, started: () => boolean) => {
  const first = m.dibs(['take', id, '--boot', '--run', 'a']);
  await until('the boot goes on', started);
  const [row] = registry(m, (db) => db.prepare('SELECT call FROM open_calls').all()) as { call: string }[];
  process.kill(Number(row!.call.split(':')[0]), 'SIGKILL');
  await first;
};
const killedSimulator = async <M extends Either>(m: M, kill: (m: M, id: string, started: () => boolean) => Promise<void>, id: string = SE) => {
  expectExit(await m.dibs(['take', id, '--run', 'a']), 0);
  m.tools.set('hang-bootstatus.txt');
  await kill(m, id, () => count(m, /simctl bootstatus/) === 1);
  off(m, 'hang-bootstatus.txt');
  m.tools.set('fail-bootstatus.txt');
  return m;
};

test('after a boot that no call has seen finish', { concurrency: true }, async (t) => {
  await Promise.all([
    ...([
      ['at once', false],
      ['after limits.boot_timeout_sec', true],
    ] as const).map(([when, late]) => t.test(`a take --boot was killed: its holder's retry ${when} exits 13 while the simulator does not boot, and the next one boots it again`, async () => {
      const m = await killedSimulator(machine(), killedBoot);
      if (late) age(m);
      expectExit(await m.dibs(['take', SE, '--boot', '--run', 'a']), 13);
      assert.deepEqual(m.tools.booted(), []);
      expectExit(await m.dibs(['take', SE, '--boot', '--run', 'a']), 13);
      off(m, 'fail-bootstatus.txt');
      const r = await m.dibs(['take', SE, '--boot', '--run', 'a']);
      expectExit(r, 0);
      assert.deepEqual(json(r).booted, BOOTED);
      assert.deepEqual(await holders(m), [`${SE} a`]);
    })),

    // simctl lists a simulator as booted only after `simctl boot`: a take before that must not pass for one of a shut-down device.
    ...([
      ['take', 'simctl boot '],
      ['take', 'simctl bootstatus'],
      ['adopt', 'simctl bootstatus'],
    ] as const).map(([verb, during]) => t.test(`its holder got the simulator by dibs ${verb} during ${during.trim()}, before the boot failed: it stays up, and a later take --boot waits until it has booted`, async () => {
      const m = machine();
      expectExit(await m.dibs(['take', SE, '--run', 'a']), 0);
      m.tools.set('fail-bootstatus.txt');
      m.tools.set('hold.txt', during);
      const first = m.dibs(['take', SE, '--boot', '--run', 'a']);
      await m.until('simctl waits', () => calls(m, /simctl/).some((l) => l.includes(during)));
      expectExit(await m.dibs([verb, SE, '--run', 'a']), 0);
      off(m, 'hold.txt');
      expectExit(await first, 13);
      off(m, 'fail-bootstatus.txt');
      age(m);
      const r = await m.dibs(['take', SE, '--boot', '--run', 'a']);
      expectExit(r, 0);
      assert.deepEqual(json(r).booted, BOOTED);
      assert.deepEqual([count(m, /simctl boot /), count(m, /simctl shutdown/)], [1, 0]);
    })),

    // An emulator that the last holder left running is ended and started again, which is a boot of its own.
    ...([
      ['a shut-down emulator', async () => {}, ['start']],
      ['an emulator its last holder left running', leftRunning, ['start', 'kill', 'start']],
    ] as const).map(([what, before, steps]) => t.test(`a take --boot of ${what} was killed: a take --boot after limits.boot_timeout_sec waits until it has booted`, async () => {
      const m = machine();
      await before(m);
      m.tools.set('still-booting.txt');
      const asked = () => count(m, /getprop/);
      const atStart = asked();
      await killedBoot(m, 'Pixel_10', () => asked() > atStart);
      age(m);
      const atKill = asked();
      const next = m.dibs(['take', 'Pixel_10', '--boot', '--run', 'a']);
      await m.until('the next call asks whether it has booted', () => asked() > atKill);
      off(m, 'still-booting.txt');
      const r = await next;
      expectExit(r, 0);
      assert.deepEqual(json(r).booted, EMULATOR);
      assert.deepEqual(emulatorSteps(m), steps);
    })),

    // Source: after two killed calls and three owners in a row, a `take --boot` exited 0 with an emulator that had not finished booting.
    ...(['take', 'adopt'] as const).map((verb) => t.test(`the first boot and the next owner's restart of an emulator were killed: the owner after them gets it by dibs ${verb}, and a later take --boot waits until it has booted`, async () => {
      const m = processMachine();
      const asked = () => count(m, /getprop/);
      m.tools.set('still-booting.txt');
      await killedProcessBoot(m, 'Pixel_10', () => asked() > 0);
      expectExit(await m.dibs(['give', '--run', 'a', '--keep-booted']), 0);
      m.tools.set('kill-caller.txt');
      expectExit(await m.dibs(['take', 'Pixel_10', '--boot', '--run', 'b']), -1);
      off(m, 'kill-caller.txt');
      expectExit(await m.dibs(['give', '--run', 'b', '--keep-booted']), 0);
      expectExit(await m.dibs([verb, 'Pixel_10', '--run', 'c']), 0);
      age(m);
      const before = asked();
      const next = m.dibs(['take', 'Pixel_10', '--boot', '--run', 'c']);
      await until('the call asks whether it has booted', () => asked() > before);
      off(m, 'still-booting.txt');
      const r = await next;
      expectExit(r, 0);
      assert.deepEqual(json(r).booted, EMULATOR);
      assert.equal(count(m, /^emulator -avd/), 1);
    })),

    // Source: README, a call that fails shuts down only what no other call of the owner uses.
    t.test('a dibs run uses the simulator under its old id: a take --boot of the new id that waits in vain leaves it running', async (t) => {
      const m = await killedSimulator(processMachine(`pin: {phone: ${SE}}\n`), killedProcessBoot, 'phone');
      const [ready, go] = [join(m.home, 'ready.txt'), join(m.home, 'go.txt')];
      t.after(() => writeFileSync(go, ''));
      const run = m.dibs(['run', '--take', 'phone', '--run', 'a', '--', '/bin/sh', '-c', ': > "$1"; i=0; while [ ! -e "$2" ] && [ $i -lt 600 ]; do sleep 0.1; i=$((i+1)); done', 'sh', ready, go]);
      await until('the command runs', () => existsSync(ready));
      writeFileSync(join(m.home, 'inventory.yaml'), withBudget(`pin: {mobile: ${SE}}\n`));
      expectExit(await m.dibs(['take', 'mobile', '--boot', '--run', 'a']), 13);
      assert.deepEqual(m.tools.booted(), [SE]);
      writeFileSync(go, '');
      expectExit(await run, 0);
    }),

    // Source: README, a device you hold that already runs is left alone.
    t.test('a simulator that has booted stays up when simctl bootstatus fails in later calls of its holder', async () => {
      const m = machine();
      expectExit(await m.dibs(['take', SE, '--run', 'a']), 0);
      expectExit(await m.dibs(['take', SE, '--boot', '--run', 'a']), 0);
      m.tools.set('fail-bootstatus.txt');
      expectExit(await m.dibs(['take', SE, '--boot', '--run', 'a']), 13);
      assert.deepEqual(m.tools.booted(), [SE]);
    }),
  ]);
});
