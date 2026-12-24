// Intent: a dibs that gets SIGTERM, SIGINT or SIGHUP while it boots a device gives back what it leased and shuts down what it started.
// Source: a caller whose timeout fired during a slow `dibs run --take ... --boot` left the lease and the simulator behind.
// The tools are stateful stand-ins (stubLifecycle): no test boots a real simulator or emulator.
import assert from 'node:assert/strict';
import type { ChildProcess } from 'node:child_process';
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { openRegistry } from '../src/registry.ts';
import { cli, cliHome, errorJson, expectExit, json, stubLifecycle, until } from './helpers.ts';

const SIM = '7DFC7024-088F-46B6-80D2-15216D206FA6'; // a simulator of the recorded list
const SERIAL = 'emulator-5554';
// Devices listed here need no discovery. The budget is fixed because half of a small CI machine's memory refuses these boots.
const INVENTORY = `limits: {memory_budget_gb: 18, boot_timeout_sec: 60}
devices:
  - {id: sim, platform: ios, type: sim, udid: ${SIM}}
  - {id: emu, platform: android, type: sim, avd: Pixel_10}
`;
// The stand-in simctl waits 60 s for a boot, so only a dibs that waited for it takes this long.
const LIMIT_MS = 30_000;

function machine() {
  const home = cliHome(INVENTORY);
  const simctl = JSON.parse(readFileSync(fileURLToPath(new URL('./fixtures/simctl-list.json', import.meta.url)), 'utf8'));
  const tools = stubLifecycle({ simctl, capabilities: {}, xctrace: '', avds: [] });
  const dibs = (...args: string[]) => cli(home, args, { env: tools.env });
  // A dibs in a process group of its own, which `signal` ends; the answer has the time since that signal.
  const start = (...args: string[]) => {
    let p!: ChildProcess;
    const ended = cli(home, args, { env: tools.env, detached: true, spawned: (child) => (p = child) });
    const signal = async (sig: NodeJS.Signals, to: 'dibs' | 'group' = 'dibs') => {
      const sent = Date.now();
      process.kill(to === 'group' ? -p.pid! : p.pid!, sig);
      const r = await ended;
      assert.ok(Date.now() - sent < LIMIT_MS, `ended ${Date.now() - sent} ms after ${sig}`);
      return r;
    };
    return { ended, signal };
  };
  const emulator = () => Number(readFileSync(join(tools.state, `pid-${SERIAL}.txt`), 'utf8'));
  return { home, tools, dibs, start, emulator, leases: async () => json(await dibs('list')).leases.map((l: { resource: string; owner_id: string }) => [l.resource, l.owner_id]) };
}

const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

function interrupted(r: Awaited<ReturnType<typeof cli>>, code: number) {
  expectExit(r, code);
  assert.equal(errorJson(r).error, 'interrupted');
  assert.equal(r.stdout, '');
}

test('a signal while dibs boots a device', { concurrency: true }, async (t) => {
  await Promise.all([
    t.test('SIGTERM to run --boot while simctl waits for the boot: no lease, no slot, the simulator is shut down and the command never starts', async () => {
      const m = machine();
      writeFileSync(join(m.home, 'inventory.yaml'), `${INVENTORY}pools: {build: 1}\n`);
      m.tools.set('hang-bootstatus.txt');
      const marker = join(m.home, 'ran.txt');
      const run = m.start('run', '--take', 'sim', '--pool', 'build', '--boot', '--run', 'a', '--', 'touch', marker);
      await until('simctl waits', () => m.tools.callLog().includes('bootstatus'));
      assert.deepEqual(m.tools.booted(), [SIM]);
      interrupted(await run.signal('SIGTERM'), 143);
      assert.deepEqual(json(await m.dibs('list')), { leases: [], pools: [] });
      assert.deepEqual(m.tools.booted(), []);
      assert.equal(existsSync(marker), false);
    }),

    t.test('Ctrl-C, a SIGINT to dibs and to the simctl it waits for, is not taken for a failed boot', async () => {
      const m = machine();
      m.tools.set('hang-bootstatus.txt');
      const take = m.start('take', 'sim', '--boot', '--run', 'a');
      await until('simctl waits', () => m.tools.callLog().includes('bootstatus'));
      interrupted(await take.signal('SIGINT', 'group'), 130);
      assert.deepEqual(await m.leases(), []);
      assert.deepEqual(m.tools.booted(), []);
    }),

    t.test('Ctrl-C while the take still asks which simulators run is an interrupt, not a failed probe', async () => {
      const m = machine();
      const xcrun = join(m.tools.bin, 'xcrun');
      writeFileSync(join(m.tools.bin, 'xcrun.real'), readFileSync(xcrun), { mode: 0o755 });
      writeFileSync(xcrun, '#!/bin/sh\ncase "$*" in "simctl list devices -j") echo > "$(dirname "$0")/state/asked.txt"; exec sleep 5 ;; esac\nexec "$(dirname "$0")/xcrun.real" "$@"\n', { mode: 0o755 });
      const take = m.start('take', 'sim', '--boot', '--run', 'a');
      await until('simctl is asked', () => existsSync(join(m.tools.state, 'asked.txt')));
      interrupted(await take.signal('SIGINT', 'group'), 130);
      assert.deepEqual(await m.leases(), []);
    }),

    // Source: two Ctrl-C on a real simulator; the second one ended `simctl shutdown` and the simulator stayed booted.
    t.test('a second Ctrl-C while the simulator shuts down does not leave it running', async () => {
      const m = machine();
      m.tools.set('hang-bootstatus.txt');
      const xcrun = join(m.tools.bin, 'xcrun');
      writeFileSync(join(m.tools.bin, 'xcrun.real'), readFileSync(xcrun), { mode: 0o755 });
      writeFileSync(xcrun, '#!/bin/sh\ncase "$*" in *"simctl shutdown"*) echo > "$(dirname "$0")/state/ending.txt"; sleep 1 ;; esac\nexec "$(dirname "$0")/xcrun.real" "$@"\n', { mode: 0o755 });
      const take = m.start('take', 'sim', '--boot', '--run', 'a');
      await until('simctl waits', () => m.tools.callLog().includes('bootstatus'));
      const first = take.signal('SIGINT', 'group');
      await until('the shutdown began', () => existsSync(join(m.tools.state, 'ending.txt')));
      await take.signal('SIGINT', 'group');
      interrupted(await first, 130);
      assert.deepEqual(m.tools.booted(), []);
      assert.deepEqual(await m.leases(), []);
    }),

    t.test('SIGTERM while the second device boots ends the emulator that is starting and the simulator that is ready, and the next take boots both', async () => {
      const m = machine();
      m.tools.set('still-booting.txt');
      const take = m.start('take', 'sim', 'emu', '--boot', '--run', 'a');
      await until('the emulator is listed', () => SERIAL in m.tools.emus());
      const pid = m.emulator();
      interrupted(await take.signal('SIGTERM'), 143);
      assert.equal(alive(pid), false);
      assert.deepEqual([m.tools.emus(), m.tools.booted()], [{}, []]);
      assert.deepEqual(await m.leases(), []);
      rmSync(join(m.tools.state, 'still-booting.txt'));
      expectExit(await m.dibs('take', 'sim', 'emu', '--boot', '--run', 'b'), 0);
      assert.notEqual(m.emulator(), pid);
      assert.deepEqual(m.tools.booted(), [SIM]);
    }),

    // Source: after a SIGTERM during the first boot, the next take of the second emulator waited for a boot nobody had started and exited 13.
    t.test('SIGTERM while the first of two emulators boots: the next take boots the second, which that call never started', async () => {
      const m = machine();
      writeFileSync(join(m.home, 'inventory.yaml'), `${INVENTORY}  - {id: emu2, platform: android, type: sim, avd: Pixel_10a}\n`);
      m.tools.set('still-booting.txt');
      const take = m.start('take', 'emu', 'emu2', '--boot', '--run', 'a');
      await until('the first emulator is listed', () => SERIAL in m.tools.emus());
      interrupted(await take.signal('SIGTERM'), 143);
      assert.deepEqual(await m.leases(), []);
      assert.deepEqual(m.tools.emus(), {});
      rmSync(join(m.tools.state, 'still-booting.txt'));
      expectExit(await m.dibs('take', 'emu2', '--boot', '--run', 'b'), 0);
      assert.deepEqual(Object.values(m.tools.emus()), ['Pixel_10a']);
    }),

    t.test('SIGHUP, as from a closed terminal, ends an emulator that adb cannot end', async () => {
      const m = machine();
      m.tools.set('still-booting.txt');
      m.tools.set(`name-of-${SERIAL}.txt`, 'Someone_Elses_AVD'); // dibs ends only a serial that answers with its AVD
      const take = m.start('take', 'emu', '--boot', '--run', 'a');
      await until('the emulator is listed', () => SERIAL in m.tools.emus());
      const pid = m.emulator();
      interrupted(await take.signal('SIGHUP'), 129);
      assert.equal(alive(pid), false);
      assert.deepEqual(await m.leases(), []);
    }),

    t.test('SIGTERM to a take whose owner is gone leaves its starting emulator to the next holder, who waits for that boot', async () => {
      const m = machine();
      m.tools.set('still-booting.txt');
      const a = m.start('take', 'emu', '--boot', '--checkout', join(m.home, 'gone worktree')); // a path that does not exist: dead owner
      await until('the emulator is listed', () => SERIAL in m.tools.emus());
      m.tools.set('emus.json', '{}'); // not listed: as a real one in its first second, so the next holder waits and does not restart it
      const holder = openRegistry(m.home).prepare('SELECT owner_id FROM leases');
      const b = m.start('take', 'emu', '--boot', '--run', 'b');
      await until('the next holder has the lease', () => (holder.get() as { owner_id: string } | undefined)?.owner_id === 'b');
      interrupted(await a.signal('SIGTERM'), 143);
      assert.equal(alive(m.emulator()), true);
      m.tools.set('emus.json', JSON.stringify({ [SERIAL]: 'Pixel_10' }));
      rmSync(join(m.tools.state, 'still-booting.txt'));
      expectExit(await b.ended, 0);
      assert.equal(m.tools.callLog().match(/emulator -avd/g)!.length, 1);
      assert.deepEqual(await m.leases(), [['emu', 'b']]);
    }),

    // dibs reads adb's answer in one blocking call, so its signal handler runs only after that call.
    t.test('SIGTERM during the last question to adb still counts: the take does not answer with a lease', async () => {
      const m = machine();
      const adb = join(m.tools.bin, 'adb');
      writeFileSync(join(m.tools.bin, 'adb.real'), readFileSync(adb), { mode: 0o755 });
      writeFileSync(adb, '#!/bin/sh\ncase "$*" in *"avd name"*) kill -TERM $PPID ;; esac\nexec "$(dirname "$0")/adb.real" "$@"\n', { mode: 0o755 });
      interrupted(await m.dibs('take', 'emu', '--boot', '--run', 'a'), 143);
      assert.deepEqual(m.tools.emus(), {});
      assert.deepEqual(await m.leases(), []);
    }),

    t.test('SIGTERM ends a take --boot --wait that waits for a busy device, and the holder keeps its lease', async () => {
      const m = machine();
      expectExit(await m.dibs('take', 'sim', 'emu', '--run', 'holder'), 0);
      const probes = () => m.tools.callLog().split('\n').filter((l) => l === 'xcrun simctl list devices -j').length;
      const before = probes();
      const take = m.start('take', 'sim|emu', '--boot', '--wait', '45', '--run', 'b'); // a choice of two is probed again on each try
      await until('the second try', () => probes() === before + 2);
      interrupted(await take.signal('SIGTERM'), 143);
      assert.deepEqual(await m.leases(), [['emu', 'holder'], ['sim', 'holder']]);
    }),
  ]);
});
