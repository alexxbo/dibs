// Intent: a dibs that gets SIGTERM, SIGINT, SIGHUP or SIGQUIT while it boots a device gives back what it leased and shuts down what it started.
// Source: a caller whose timeout fired during a slow `dibs run --take ... --boot` left the lease and the simulator behind.
// What another call of the same owner uses stays: the second group.
// The tools are stateful stand-ins (stubLifecycle): no test boots a real simulator or emulator.
// Most cases drive the boot module on a controlled clock (controlled.ts). Those that need a process start dibs itself (`processMachine`):
// a `dibs run`, a pool slot, a signal during a tool call that dibs makes synchronously, and an emulator that only a signal can end.
import assert from 'node:assert/strict';
import type { ChildProcess } from 'node:child_process';
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { openRegistry } from '../src/registry.ts';
import { machine as controlledMachine } from './controlled.ts';
import { bothWaitFor, cli, cliHome, clocked, doomedWorktree, errorJson, expectExit, json, stubLifecycle, until } from './helpers.ts';

const SIM = '7DFC7024-088F-46B6-80D2-15216D206FA6'; // a simulator of the recorded list
const OTHER_SIM = '50A1EA9F-EFD4-4E30-93F4-8450964E97D8'; // and one more
const SERIAL = 'emulator-5554';
// Devices listed here need no discovery. The budget is fixed because half of a small CI machine's memory refuses these boots.
const INVENTORY = `limits: {memory_budget_gb: 18, boot_timeout_sec: 60}
devices:
  - {id: sim, platform: ios, type: sim, udid: ${SIM}}
  - {id: emu, platform: android, type: sim, avd: Pixel_10}
  - {id: tab, platform: ios, type: sim, udid: ${OTHER_SIM}}
`;
const SHORT_BOOTS = INVENTORY.replace('boot_timeout_sec: 60', 'boot_timeout_sec: 10');
// The stand-in simctl waits 60 s for a boot, so only a dibs that waited for it takes this long.
const LIMIT_MS = 30_000;

function processMachine() {
  const home = cliHome(INVENTORY);
  const simctl = JSON.parse(readFileSync(fileURLToPath(new URL('./fixtures/simctl-list.json', import.meta.url)), 'utf8'));
  const tools = stubLifecycle({ simctl, capabilities: {}, xctrace: '', avds: [] });
  const dibs = (...args: string[]) => cli(home, args, { env: tools.env });
  // A dibs in a process group of its own, which `signal` ends; the answer has the time since that signal.
  const start = (...args: string[]) => {
    let p!: ChildProcess;
    const call = clocked(home, args, { env: tools.env, detached: true, spawned: (child) => (p = child) });
    const signal = async (sig: NodeJS.Signals, to: 'dibs' | 'group' = 'dibs', limitMs = LIMIT_MS) => {
      const sent = Date.now();
      process.kill(to === 'group' ? -p.pid! : p.pid!, sig);
      const r = await call.ended;
      assert.ok(Date.now() - sent < limitMs, `ended ${Date.now() - sent} ms after ${sig}`);
      return r;
    };
    return { ...call, signal };
  };
  const emulator = () => Number(readFileSync(join(tools.state, `pid-${SERIAL}.txt`), 'utf8'));
  return { home, tools, dibs, start, emulator, until, alive: (pid: number) => alive(pid), bothWaitFor: (...ids: string[]) => bothWaitFor({ home }, ...ids), leases: async () => json(await dibs('list')).leases.map((l: { resource: string; owner_id: string }) => [l.resource, l.owner_id]) };
}

// The same machine for the boot module, with the same calls.
function machine() {
  const m = controlledMachine(INVENTORY);
  return {
    ...m,
    dibs: (...args: string[]) => m.dibs(args),
    start: (...args: string[]) => m.start(args),
    leases: async () => json(await m.dibs(['list'])).leases.map((l: { resource: string; owner_id: string }) => [l.resource, l.owner_id]),
    bothWaitFor: async (...ids: string[]) => {
      const db = openRegistry(m.home);
      const calls = db.prepare(`SELECT count(*) AS n FROM open_calls WHERE resource IN (${ids.map(() => '?')})`);
      await m.until(`two calls boot ${ids}`, () => (calls.get(...ids) as { n: number }).n === 2);
      db.close();
    },
  };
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
      const m = processMachine();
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
      await m.until('simctl waits', () => m.tools.callLog().includes('bootstatus'));
      interrupted(await take.signal('SIGINT'), 130);
      assert.deepEqual(await m.leases(), []);
      assert.deepEqual(m.tools.booted(), []);
    }),

    t.test('Ctrl-C while the take still asks which simulators run is an interrupt, not a failed probe', async () => {
      const m = processMachine();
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
      const m = processMachine();
      m.tools.set('hang-bootstatus.txt');
      m.tools.set('hold-shutdown.txt');
      const take = m.start('take', 'sim', '--boot', '--run', 'a');
      await until('simctl waits', () => m.tools.callLog().includes('bootstatus'));
      const first = take.signal('SIGINT', 'group');
      await until('the shutdown began', () => m.tools.callLog().includes('simctl shutdown'));
      const second = take.signal('SIGINT', 'group');
      rmSync(join(m.tools.state, 'hold-shutdown.txt')); // only now, so that the second Ctrl-C always comes during the shutdown
      await second;
      interrupted(await first, 130);
      assert.deepEqual(m.tools.booted(), []);
      assert.deepEqual(await m.leases(), []);
    }),

    t.test('SIGTERM while the second device boots ends the emulator that is starting and the simulator that is ready, and the next take boots both', async () => {
      const m = machine();
      m.tools.set('still-booting.txt');
      const take = m.start('take', 'sim', 'emu', '--boot', '--run', 'a');
      await m.until('the emulator is listed', () => SERIAL in m.tools.emus());
      const pid = m.emulator();
      interrupted(await take.signal('SIGTERM'), 143);
      assert.equal(m.alive(pid), false);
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
      await m.until('the first emulator is listed', () => SERIAL in m.tools.emus());
      interrupted(await take.signal('SIGTERM'), 143);
      assert.deepEqual(await m.leases(), []);
      assert.deepEqual(m.tools.emus(), {});
      rmSync(join(m.tools.state, 'still-booting.txt'));
      expectExit(await m.dibs('take', 'emu2', '--boot', '--run', 'b'), 0);
      assert.deepEqual(Object.values(m.tools.emus()), ['Pixel_10a']);
    }),

    // Source: audit finding cli-17. SIGQUIT is Ctrl-\ in a terminal.
    t.test('SIGQUIT gives the lease back and shuts the simulator down', async () => {
      const m = machine();
      m.tools.set('hang-bootstatus.txt');
      const take = m.start('take', 'sim', '--boot', '--run', 'a');
      await m.until('simctl waits', () => m.tools.callLog().includes('bootstatus'));
      interrupted(await take.signal('SIGQUIT'), 131);
      assert.deepEqual(await m.leases(), []);
      assert.deepEqual(m.tools.booted(), []);
    }),

    t.test('SIGHUP, as from a closed terminal, ends an emulator that adb cannot end', async () => {
      const m = processMachine();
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
      const owner = doomedWorktree(m.home);
      const a = m.start('take', 'emu', '--boot', '--checkout', owner.path);
      await m.until('the emulator is listed', () => SERIAL in m.tools.emus());
      owner.remove();
      m.tools.set('emus.json', '{}'); // not listed: as a real one in its first second, so the next holder waits and does not restart it
      const holder = openRegistry(m.home).prepare('SELECT owner_id FROM leases');
      const b = m.start('take', 'emu', '--boot', '--run', 'b');
      await m.until('the next holder has the lease', () => (holder.get() as { owner_id: string } | undefined)?.owner_id === 'b');
      interrupted(await a.signal('SIGTERM'), 143);
      assert.equal(m.alive(m.emulator()), true);
      m.tools.set('emus.json', JSON.stringify({ [SERIAL]: 'Pixel_10' }));
      rmSync(join(m.tools.state, 'still-booting.txt'));
      expectExit(await b.ended, 0);
      assert.equal(m.tools.callLog().match(/emulator -avd/g)!.length, 1);
      assert.deepEqual(await m.leases(), [['emu', 'b']]);
    }),

    // dibs reads adb's answer in one blocking call, so its signal handler runs only after that call.
    t.test('SIGTERM during the last question to adb still counts: the take does not answer with a lease', async () => {
      const m = processMachine();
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
      await m.until('the second try', () => probes() === before + 2);
      interrupted(await take.signal('SIGTERM'), 143);
      assert.deepEqual(await m.leases(), [['emu', 'holder'], ['sim', 'holder']]);
    }),
  ]);
});

// Source: while a take --boot waited for its emulator, a second one of the same owner exited 0 with the simulator that was ready. Then the
// emulator failed, and the first call shut that simulator down and gave its lease back. Other owners could take it.
test('a call that ends before its devices are ready, while another call of its owner uses one of them', async (t) => {
  type Machine = ReturnType<typeof machine> | ReturnType<typeof processMachine>;
  // Devices boot in the order they are named, so a simulator named before the emulator is ready once this returns.
  const waitingForEmulator = async <M extends Machine>(m: M, ...args: string[]): Promise<ReturnType<M['start']>> => {
    m.tools.set('still-booting.txt');
    const call = m.start(...args) as ReturnType<M['start']>;
    await m.until('the emulator is listed', () => SERIAL in m.tools.emus());
    return call;
  };
  const emulatorReady = (m: Machine) => rmSync(join(m.tools.state, 'still-booting.txt'));
  const setInventory = (m: Machine, text = INVENTORY) => writeFileSync(join(m.home, 'inventory.yaml'), text);
  const renameDevices = (m: Machine, prefix = 'warm') => setInventory(m, INVENTORY.replace(/id: (sim|emu),/g, `id: ${prefix}-$1,`));
  // The ids of the two simulators change places.
  const swapIds = (m: Machine) => setInventory(m, INVENTORY.replace(/id: (sim|tab),/g, (_, id) => `id: ${id === 'sim' ? 'tab' : 'sim'},`));
  const starts = (m: Machine) => m.tools.callLog().match(/emulator -avd/g)!.length;
  // A dibs run of a device whose command goes on until `end`, or for 30 s: if a test fails before that, the command must still end.
  const runOf = async (m: Machine, id: string, ...flags: string[]) => {
    const [started, go] = [join(m.home, 'started.txt'), join(m.home, 'go.txt')];
    const command = 'echo > "$1"; i=0; while [ ! -e "$2" ] && [ $i -lt 300 ]; do sleep 0.1; i=$((i+1)); done';
    const run = m.start('run', '--take', id, ...flags, '--run', 'x', '--', '/bin/sh', '-c', command, 'sh', started, go);
    await until('the command runs', () => existsSync(started));
    return {
      end: async () => {
        writeFileSync(go, '');
        expectExit(await run.ended, 0);
      },
    };
  };

  await Promise.all([
    t.test('its boot fails: the simulator another take --boot was answered with stays on and leased', async () => {
      const m = machine();
      const first = await waitingForEmulator(m, 'take', 'sim', 'emu', '--boot', '--run', 'x');
      expectExit(await m.dibs('take', 'sim', '--boot', '--run', 'x'), 0);
      m.crash(m.emulator());
      expectExit(await first.ended, 13);
      assert.deepEqual(await m.leases(), [['sim', 'x']]);
      assert.deepEqual(m.tools.booted(), [SIM]);
      expectExit(await m.dibs('take', 'sim', '--run', 'y'), 2);
      expectExit(await m.dibs('give', '--run', 'x'), 0);
      assert.deepEqual(m.tools.booted(), []);
    }),

    t.test('SIGTERM: the simulator and the port a take without --boot was answered with stay', async () => {
      const m = machine();
      const first = await waitingForEmulator(m, 'take', 'sim', 'port', 'emu', '--boot', '--run', 'x');
      const second = await m.dibs('take', 'sim', 'port', '--run', 'x');
      expectExit(second, 0);
      interrupted(await first.signal('SIGTERM'), 143);
      const answered = json(second).leases.map((l: { resource: string }) => [l.resource, 'x']);
      assert.equal(answered.length, 2);
      assert.deepEqual(await m.leases(), answered.sort());
      assert.deepEqual([m.tools.booted(), m.tools.emus()], [[SIM], {}]);
    }),

    t.test('SIGTERM: a simulator it starts after a take without --boot was answered with it stays on and leased', async () => {
      const m = machine();
      const first = await waitingForEmulator(m, 'take', 'emu', 'sim', '--boot', '--run', 'x');
      expectExit(await m.dibs('take', 'sim', '--run', 'x'), 0);
      m.tools.set('hang-bootstatus.txt');
      emulatorReady(m);
      await m.until('the first call waits for the simulator', () => m.tools.callLog().includes('bootstatus'));
      interrupted(await first.signal('SIGTERM'), 143);
      assert.deepEqual(await m.leases(), [['sim', 'x']]);
      assert.deepEqual([m.tools.booted(), m.tools.emus()], [[SIM], {}]);
      expectExit(await m.dibs('give', '--run', 'x'), 0);
      assert.deepEqual(m.tools.booted(), []);
    }),

    t.test('SIGTERM to a third call: the first one still gets the simulator, also when a take without --boot came in between', async () => {
      const m = machine();
      const first = await waitingForEmulator(m, 'take', 'emu', 'sim', '--boot', '--run', 'x');
      expectExit(await m.dibs('take', 'sim', '--run', 'x'), 0);
      const waits = () => m.tools.callLog().match(/bootstatus/g)?.length ?? 0;
      m.tools.set('hold.txt', 'simctl bootstatus');
      const third = m.start('take', 'sim', '--boot', '--run', 'x');
      await m.until('the third call waits for the simulator it started', () => waits() === 1);
      emulatorReady(m);
      await m.until('the first call waits for it too', () => waits() === 2);
      interrupted(await third.signal('SIGTERM'), 143);
      assert.deepEqual(m.tools.booted(), [SIM]);
      m.tools.set('hold.txt');
      expectExit(await first.ended, 0);
      assert.deepEqual(await m.leases(), [['emu', 'x'], ['sim', 'x']]);
      assert.deepEqual(m.tools.booted(), [SIM]);
    }),

    t.test('SIGINT: a take --boot that still waits for the emulator the first call started gets it', async () => {
      const m = machine();
      const first = await waitingForEmulator(m, 'take', 'emu', '--boot', '--run', 'x');
      const second = m.start('take', 'emu', '--boot', '--run', 'x');
      await m.bothWaitFor('emu');
      interrupted(await first.signal('SIGINT'), 130);
      emulatorReady(m);
      expectExit(await second.ended, 0);
      assert.equal(m.alive(m.emulator()), true);
      assert.equal(starts(m), 1);
      assert.deepEqual(await m.leases(), [['emu', 'x']]);
    }),

    t.test('its time is up: a take --boot with time left gets the emulator', async () => {
      const m = machine();
      setInventory(m, SHORT_BOOTS);
      const first = await waitingForEmulator(m, 'take', 'emu', '--boot', '--run', 'x');
      setInventory(m);
      const second = m.start('take', 'emu', '--boot', '--run', 'x');
      await m.bothWaitFor('emu');
      const failed = await first.ended;
      expectExit(failed, 13);
      assert.match(errorJson(failed).message, /did not boot within 10s/);
      emulatorReady(m);
      expectExit(await second.ended, 0);
      assert.equal(m.alive(m.emulator()), true);
      assert.equal(starts(m), 1);
      assert.deepEqual(await m.leases(), [['emu', 'x']]);
    }),

    // The first call has the only handle on an emulator adb does not know: left running, nobody could end it.
    t.test('SIGTERM: an emulator adb does not list ends, also when another call waits for it', async () => {
      const m = processMachine();
      const first = await waitingForEmulator(m, 'take', 'emu', '--boot', '--run', 'x');
      m.tools.set('emus.json', '{}');
      const second = m.start('take', 'emu', '--boot', '--run', 'x');
      await m.bothWaitFor('emu');
      interrupted(await first.signal('SIGTERM', 'dibs', 10_000), 143); // README: a caller sends SIGKILL 10 s later
      assert.equal(m.alive(m.emulator()), false);
      interrupted(await second.signal('SIGTERM'), 143);
      assert.deepEqual(await m.leases(), []);
    }),

    ...(['SIGTERM', 'SIGKILL'] as const).map((sig) =>
      t.test(`${sig}, then the call that also waited gets SIGTERM: nothing is left`, async () => {
        const m = machine();
        const first = await waitingForEmulator(m, 'take', 'sim', 'emu', '--boot', '--run', 'x');
        const second = m.start('take', 'sim', 'emu', '--boot', '--run', 'x');
        await m.bothWaitFor('emu');
        await first.signal(sig);
        assert.deepEqual(await m.leases(), [['emu', 'x'], ['sim', 'x']]);
        interrupted(await second.signal('SIGTERM'), 143);
        assert.deepEqual(await m.leases(), []);
        assert.deepEqual([m.tools.booted(), m.tools.emus()], [[], {}]);
        assert.equal(m.alive(m.emulator()), false);
      })),

    // Source: README, if all of the calls fail, the last one shuts down what they started. After a rename in inventory.yaml each call has a
    // lease of its own, and the emulator the calls waited for ran on.
    ...(['first', 'second'] as const).map((sooner) =>
      t.test(`SIGTERM to both, the ${sooner} call first, after the second one took the emulator under its new id: nothing is left`, async () => {
        const m = machine();
        const first = await waitingForEmulator(m, 'take', 'emu', '--boot', '--run', 'x');
        renameDevices(m);
        const second = m.start('take', 'warm-emu', '--boot', '--run', 'x');
        await m.bothWaitFor('emu', 'warm-emu');
        const [one, other] = sooner === 'first' ? [first, second] : [second, first];
        interrupted(await one.signal('SIGTERM'), 143);
        assert.equal(m.alive(m.emulator()), true);
        interrupted(await other.signal('SIGTERM'), 143);
        assert.equal(m.alive(m.emulator()), false);
        assert.deepEqual([await m.leases(), m.tools.emus(), starts(m)], [[], {}, 1]);
      })),

    t.test('SIGTERM to both, with the emulator ready and the simulator still booting, after the second one took them under new ids: nothing is left', async () => {
      const m = machine();
      m.tools.set('hang-bootstatus.txt');
      const first = m.start('take', 'emu', 'sim', '--boot', '--run', 'x');
      await m.until('simctl waits', () => m.tools.callLog().includes('bootstatus'));
      renameDevices(m);
      const second = m.start('take', 'warm-emu', 'warm-sim', '--boot', '--run', 'x');
      await m.bothWaitFor('sim', 'warm-sim');
      interrupted(await first.signal('SIGTERM'), 143);
      assert.deepEqual([m.tools.booted(), Object.keys(m.tools.emus())], [[SIM], [SERIAL]]);
      interrupted(await second.signal('SIGTERM'), 143);
      assert.deepEqual([await m.leases(), m.tools.booted(), m.tools.emus()], [[], [], {}]);
    }),

    // Source: README, a device that another call of the same owner uses stays. The third call ended the emulator in use, because the first one
    // had left it to that call.
    ...([['a take was answered with', 'warm'], ['a take was answered with before one more rename', 'hot'], ['a dibs run uses', 'warm']] as const).map(([use, last]) =>
      t.test(`SIGTERM to the first and the third call, which took them under new ids: the emulator ${use} stays on and leased`, async () => {
        const m = use === 'a dibs run uses' ? processMachine() : machine();
        m.tools.set('hang-bootstatus.txt');
        const first = m.start('take', 'emu', 'sim', '--boot', '--run', 'x');
        await m.until('simctl waits', () => m.tools.callLog().includes('bootstatus'));
        renameDevices(m);
        const run = use === 'a dibs run uses' ? await runOf(m, 'warm-emu', '--boot') : null;
        if (!run) expectExit(await m.dibs('take', 'warm-emu', '--boot', '--run', 'x'), 0);
        renameDevices(m, last);
        const third = m.start('take', `${last}-emu`, `${last}-sim`, '--boot', '--run', 'x');
        await m.bothWaitFor('sim', `${last}-sim`);
        interrupted(await first.signal('SIGTERM'), 143);
        interrupted(await third.signal('SIGTERM'), 143);
        assert.deepEqual([await m.leases(), m.tools.booted(), Object.keys(m.tools.emus())], [[['warm-emu', 'x']], [], [SERIAL]]);
        assert.equal(m.alive(m.emulator()), true);
        await (run ? run.end() : m.dibs('give', '--run', 'x'));
        assert.deepEqual([await m.leases(), m.tools.emus()], [[], {}]);
      })),

    // Source: the ask that a device taken again under its new id, before the first call has started it, stays on when that call fails, as it
    // does when its id stays the same. The first call took back the boot record that had moved to the second lease, and ended the device.
    ...([['a new id', renameDevices, 'warm-sim', 'warm-sim'], ['the id of another owner', swapIds, 'tab', SIM]] as const).map(([what, move, id, lease]) =>
      t.test(`SIGTERM: a simulator it starts after a take was answered with it under ${what} stays on and leased`, async () => {
        const m = machine();
        expectExit(await m.dibs('take', 'tab', '--run', 'a'), 0);
        const first = await waitingForEmulator(m, 'take', 'emu', 'sim', '--boot', '--run', 'x');
        move(m);
        expectExit(await m.dibs('take', id, '--run', 'x'), 0);
        m.tools.set('hang-bootstatus.txt');
        emulatorReady(m);
        await m.until('the first call waits for the simulator', () => m.tools.callLog().includes('bootstatus'));
        interrupted(await first.signal('SIGTERM'), 143);
        assert.deepEqual([m.tools.booted(), m.tools.emus()], [[SIM], {}]);
        assert.deepEqual(await m.leases(), [[lease, 'x'], ['tab', 'a']].sort());
        expectExit(await m.dibs('give', '--run', 'x'), 0);
        assert.deepEqual([await m.leases(), m.tools.booted()], [[['tab', 'a']], []]);
      })),

    // Source: the ask that a device someone starts by hand, after the first call failed or got SIGKILL without starting it, stays on when its owner
    // gives back the lease it has, by the same id or a new one, and that dibs asks no tool to shut down a device that no dibs call has started.
    // The start that never came stayed on record, and the give ended the device.
    ...([
      ['SIGTERM', 'a new id', renameDevices, 'warm-sim'],
      ['SIGKILL', 'the same id', () => {}, 'sim'],
      ['SIGKILL', 'a new id', renameDevices, 'warm-sim'],
      ['its lease is given back', 'a new id', renameDevices, 'warm-sim'],
      ['its lease is given back', 'the id of another owner', swapIds, 'tab'],
      ['the last give comes', 'the same id', () => {}, 'sim'],
    ] as const).map(([end, what, move, id]) =>
      t.test(`${end} before it starts a simulator that a take was answered with under ${what}: a give leaves the simulator on when someone has started it by hand`, async () => {
        const m = machine();
        expectExit(await m.dibs('take', 'tab', '--run', 'a'), 0);
        const first = await waitingForEmulator(m, 'take', 'emu', 'sim', '--boot', '--run', 'x');
        move(m);
        expectExit(await m.dibs('take', id, '--run', 'x'), 0);
        if (end === 'SIGTERM') interrupted(await first.signal('SIGTERM'), 143);
        else if (end === 'SIGKILL') await first.signal('SIGKILL');
        else if (end === 'its lease is given back') {
          expectExit(await m.dibs('give', 'sim', '--run', 'x'), 0);
          emulatorReady(m);
          expectExit(await first.ended, 13);
        }
        m.tools.set('ios-booted.txt', SIM);
        expectExit(await m.dibs('give', '--run', 'x'), 0);
        if (end === 'the last give comes') expectExit(await first.ended, 13);
        assert.deepEqual([await m.leases(), m.tools.booted()], [[['tab', 'a']], [SIM]]);
      })),

    // Source: README, the cap counts every booted simulator and emulator. A start that the first call planned and never made is none, but it
    // counted as a boot in progress while its owner had a lease on the simulator, and a boot that just fits the cap was refused.
    ...(['SIGTERM', 'its lease is given back after a rename'] as const).map((end) =>
      t.test(`${end} before it starts a simulator that a take was answered with: the cap does not count that simulator`, async () => {
        const m = machine();
        const capped = INVENTORY.replace('limits: {', 'limits: {max_booted: 2, ');
        setInventory(m, capped);
        const first = await waitingForEmulator(m, 'take', 'emu', 'sim', '--boot', '--run', 'x');
        if (end === 'SIGTERM') {
          expectExit(await m.dibs('take', 'sim', '--run', 'x'), 0);
          interrupted(await first.signal('SIGTERM'), 143);
          emulatorReady(m);
        } else {
          setInventory(m, capped.replace('id: sim,', 'id: warm-sim,'));
          expectExit(await m.dibs('take', 'warm-sim', '--run', 'x'), 0);
          expectExit(await m.dibs('give', 'sim', '--run', 'x'), 0);
          emulatorReady(m);
          expectExit(await first.ended, 13);
        }
        expectExit(await m.dibs('take', 'emu', 'tab', '--boot', '--run', 'y'), 0);
        assert.deepEqual([m.tools.booted(), Object.keys(m.tools.emus())], [[OTHER_SIM], [SERIAL]]);
      })),

    // Source: the same ask. The second lease is older than the first call, so only the answer tells that the simulator is in use.
    ...['a take was answered with', 'a dibs run uses'].map((use) =>
      t.test(`SIGTERM: a simulator it starts after ${use} it under its former id stays on, with the lease its owner had under that id`, async () => {
        const m = use === 'a dibs run uses' ? processMachine() : machine();
        expectExit(await m.dibs('take', 'sim', '--run', 'x'), 0);
        renameDevices(m);
        const first = await waitingForEmulator(m, 'take', 'warm-emu', 'warm-sim', '--boot', '--run', 'x');
        setInventory(m);
        const run = use === 'a dibs run uses' ? await runOf(m, 'sim') : null;
        if (!run) expectExit(await m.dibs('take', 'sim', '--run', 'x'), 0);
        m.tools.set('hang-bootstatus.txt');
        emulatorReady(m);
        await m.until('the first call waits for the simulator', () => m.tools.callLog().includes('bootstatus'));
        interrupted(await first.signal('SIGTERM'), 143);
        assert.deepEqual([await m.leases(), m.tools.booted(), m.tools.emus()], [[['sim', 'x']], [SIM], {}]);
        await run?.end();
        expectExit(await m.dibs('give', '--run', 'x'), 0);
        assert.deepEqual(m.tools.booted(), []);
      })),

    // Source: the same ask, for a call that fails.
    t.test('its boot fails: a simulator it starts after a take was answered with it under a new id stays on and leased', async () => {
      const m = machine();
      const first = await waitingForEmulator(m, 'take', 'emu', 'sim', '--boot', '--run', 'x');
      renameDevices(m);
      expectExit(await m.dibs('take', 'warm-sim', '--run', 'x'), 0);
      m.tools.set('fail-bootstatus.txt');
      emulatorReady(m);
      expectExit(await first.ended, 13);
      assert.deepEqual([await m.leases(), m.tools.booted(), m.tools.emus()], [[['warm-sim', 'x']], [SIM], {}]);
    }),

    // Source: README, a call that fails leaves the devices that a second call of its owner got. The first call ends the emulator process it
    // started by itself, not over adb, and did so under the second lease.
    t.test('its time is up: an emulator that a take was answered with under a new id while it booted stays on and leased', async () => {
      const m = machine();
      setInventory(m, SHORT_BOOTS);
      const first = await waitingForEmulator(m, 'take', 'emu', '--boot', '--run', 'x');
      renameDevices(m);
      expectExit(await m.dibs('take', 'warm-emu', '--run', 'x'), 0);
      const failed = await first.ended;
      expectExit(failed, 13);
      assert.match(errorJson(failed).message, /did not boot within 10s/);
      assert.deepEqual(await m.leases(), [['warm-emu', 'x']]);
      assert.equal(m.alive(m.emulator()), true);
      expectExit(await m.dibs('give', '--run', 'x'), 0);
      assert.deepEqual([m.tools.emus(), m.alive(m.emulator())], [{}, false]);
    }),

    // Source, also for the next three tests: README, if a boot fails, dibs shuts down what that call started. Nobody uses the device.
    t.test('SIGTERM: a simulator it starts after a take was answered with it under a new id and gave that back is shut down', async () => {
      const m = machine();
      const first = await waitingForEmulator(m, 'take', 'emu', 'sim', '--boot', '--run', 'x');
      renameDevices(m);
      expectExit(await m.dibs('take', 'warm-sim', '--run', 'x'), 0);
      m.tools.set('hang-bootstatus.txt');
      emulatorReady(m);
      await m.until('the first call waits for the simulator', () => m.tools.callLog().includes('bootstatus'));
      expectExit(await m.dibs('give', 'warm-sim', '--run', 'x'), 0);
      interrupted(await first.signal('SIGTERM'), 143);
      assert.deepEqual([await m.leases(), m.tools.booted(), m.tools.emus()], [[], [], {}]);
    }),

    t.test('SIGTERM: a simulator it started under a new id is shut down, and the lease its owner had before under the old id stays', async () => {
      const m = machine();
      expectExit(await m.dibs('take', 'sim', '--run', 'x'), 0);
      renameDevices(m);
      m.tools.set('hang-bootstatus.txt');
      const call = m.start('take', 'warm-sim', '--boot', '--run', 'x');
      await m.until('simctl waits', () => m.tools.callLog().includes('bootstatus'));
      interrupted(await call.signal('SIGTERM'), 143);
      assert.deepEqual([await m.leases(), m.tools.booted()], [[['sim', 'x']], []]);
    }),

    t.test('SIGTERM to a second call: a simulator it started under a new id is shut down after a give of the old one, with which a take was answered', async () => {
      const m = machine();
      const first = await waitingForEmulator(m, 'take', 'emu', 'sim', '--boot', '--run', 'x');
      expectExit(await m.dibs('take', 'sim', '--run', 'x'), 0);
      renameDevices(m);
      m.tools.set('hang-bootstatus.txt');
      const second = m.start('take', 'warm-sim', '--boot', '--run', 'x');
      await m.until('the second call waits for the simulator it started', () => m.tools.callLog().includes('bootstatus'));
      expectExit(await m.dibs('give', 'sim', '--run', 'x'), 0);
      interrupted(await first.signal('SIGTERM'), 143);
      assert.deepEqual(m.tools.booted(), [SIM]);
      interrupted(await second.signal('SIGTERM'), 143);
      assert.deepEqual([await m.leases(), m.tools.booted(), m.tools.emus()], [[], [], {}]);
    }),

    t.test('SIGTERM: a simulator it starts after a take --boot that waited for it under a new id was killed is shut down', async () => {
      const m = machine();
      const first = await waitingForEmulator(m, 'take', 'emu', 'sim', '--boot', '--run', 'x');
      renameDevices(m);
      const second = m.start('take', 'warm-emu', 'warm-sim', '--boot', '--run', 'x');
      await m.bothWaitFor('emu', 'warm-emu');
      await second.signal('SIGKILL');
      m.tools.set('hang-bootstatus.txt');
      emulatorReady(m);
      await m.until('the first call waits for the simulator', () => m.tools.callLog().includes('bootstatus'));
      interrupted(await first.signal('SIGTERM'), 143);
      assert.deepEqual(m.tools.booted(), []);
    }),

    // Source: README, a device that was already running stays on.
    t.test('SIGTERM: a simulator that ran before stays on under its old id, also after a take was answered with it under the new one and gave that back', async () => {
      const m = machine();
      expectExit(await m.dibs('take', 'sim', '--run', 'x'), 0);
      renameDevices(m);
      expectExit(await m.dibs('take', 'warm-sim', '--boot', '--run', 'x'), 0);
      setInventory(m);
      const call = await waitingForEmulator(m, 'take', 'sim', 'emu', '--boot', '--run', 'x');
      renameDevices(m);
      expectExit(await m.dibs('take', 'warm-sim', '--run', 'x'), 0);
      expectExit(await m.dibs('give', 'warm-sim', '--run', 'x'), 0);
      interrupted(await call.signal('SIGTERM'), 143);
      assert.deepEqual([await m.leases(), m.tools.booted(), m.tools.emus()], [[['sim', 'x']], [SIM], {}]);
    }),

    // Source, also for the next group: README, a call that fails leaves the devices that another call of its owner got, and dibs shuts down a
    // device held under two ids only after both are given back.
    ...[false, true].map((before) =>
      t.test(`SIGTERM to a second call: a simulator it started under a new id stays on after the first call was answered with it${before ? ', on a lease from before' : ''}`, async () => {
        const m = machine();
        if (before) expectExit(await m.dibs('take', 'sim', '--run', 'x'), 0);
        const first = await waitingForEmulator(m, 'take', 'emu', 'sim', '--boot', '--run', 'x');
        renameDevices(m);
        m.tools.set('hold.txt', `simctl bootstatus ${OTHER_SIM}`);
        const second = m.start('take', 'warm-sim', 'tab', '--boot', '--run', 'x');
        await m.until('the second call waits for its other simulator', () => m.tools.callLog().includes(`bootstatus ${OTHER_SIM}`));
        emulatorReady(m);
        expectExit(await first.ended, 0);
        interrupted(await second.signal('SIGTERM'), 143);
        assert.deepEqual([await m.leases(), m.tools.booted(), Object.keys(m.tools.emus())], [[['emu', 'x'], ['sim', 'x']], [SIM], [SERIAL]]);
        expectExit(await m.dibs('give', '--run', 'x'), 0);
        assert.deepEqual([m.tools.booted(), m.tools.emus()], [[], {}]);
      })),

    ...([
      ['the first call first', 'warm-sim', false],
      ['the third call first', 'warm-sim', false],
      ['the first call first, when a take also had it under the old id', 'warm-sim', true],
      ['the first call first, when the third takes it under one more id', 'hot-sim', false],
    ] as const).map(([order, last, both]) =>
      t.test(`SIGTERM to the first and a third call, which boot a simulator that a take was answered with under a new id: it stays on and leased, ${order}`, async () => {
        const m = machine();
        const first = await waitingForEmulator(m, 'take', 'emu', 'sim', '--boot', '--run', 'x');
        if (both) expectExit(await m.dibs('take', 'sim', '--run', 'x'), 0);
        renameDevices(m);
        expectExit(await m.dibs('take', 'warm-sim', '--run', 'x'), 0);
        if (last === 'hot-sim') renameDevices(m, 'hot');
        m.tools.set('hang-bootstatus.txt');
        const third = m.start('take', last, '--boot', '--run', 'x');
        const waits = () => m.tools.callLog().match(/bootstatus/g)?.length ?? 0;
        await m.until('the third call waits for the simulator it started', () => waits() === 1);
        emulatorReady(m);
        await m.until('the first call waits for it too', () => waits() === 2);
        const [one, other] = order === 'the third call first' ? [third, first] : [first, third];
        interrupted(await one.signal('SIGTERM'), 143);
        assert.deepEqual(m.tools.booted(), [SIM]);
        interrupted(await other.signal('SIGTERM'), 143);
        assert.deepEqual([await m.leases(), m.tools.booted(), m.tools.emus()], [[...(both ? [['sim', 'x']] : []), ['warm-sim', 'x']], [SIM], {}]);
      })),

    // Source: the ask, "as it does when the id stays the same". The further call joins a lease that says nothing of the answer under the other id.
    ...[false, true].map((killed) =>
      t.test(`SIGTERM to the first and a further call, which started the simulator under a lease ${killed ? 'of a killed call' : 'from before the first'}: it stays on under the id with which a take was answered`, async () => {
        const m = machine();
        if (!killed) expectExit(await m.dibs('take', 'sim', '--run', 'x'), 0);
        if (!killed) renameDevices(m);
        const [emu, sim, other] = killed ? ['emu', 'sim', 'warm-sim'] : ['warm-emu', 'warm-sim', 'sim'];
        const first = await waitingForEmulator(m, 'take', emu!, sim!, '--boot', '--run', 'x');
        expectExit(await m.dibs('take', sim!, '--run', 'x'), 0);
        if (killed) {
          renameDevices(m);
          const second = m.start('take', 'warm-emu', 'warm-sim', '--boot', '--run', 'x');
          await m.bothWaitFor('emu', 'warm-emu');
          await second.signal('SIGKILL');
        } else setInventory(m);
        m.tools.set('hang-bootstatus.txt');
        const further = m.start('take', other!, '--boot', '--run', 'x');
        await m.until('the further call waits for the simulator it started', () => m.tools.callLog().includes('bootstatus'));
        interrupted(await first.signal('SIGTERM'), 143);
        interrupted(await further.signal('SIGTERM'), 143);
        assert.deepEqual(m.tools.booted(), [SIM]);
        assert.ok((await m.leases()).some(([name]: string[]) => name === sim));
      })),

    // Source: the ask, "as it does when the id stays the same": no call was answered, so the last one to fail ends what was booted for them.
    t.test('SIGTERM to the first and a further call, which started the simulator under a lease of a killed call, with no answer: it is shut down', async () => {
      const m = machine();
      const first = await waitingForEmulator(m, 'take', 'emu', 'sim', '--boot', '--run', 'x');
      renameDevices(m);
      const second = m.start('take', 'warm-emu', 'warm-sim', '--boot', '--run', 'x');
      await m.bothWaitFor('emu', 'warm-emu');
      await second.signal('SIGKILL');
      m.tools.set('hang-bootstatus.txt');
      const further = m.start('take', 'warm-sim', '--boot', '--run', 'x');
      await m.until('the further call waits for the simulator it started', () => m.tools.callLog().includes('bootstatus'));
      interrupted(await first.signal('SIGTERM'), 143);
      assert.deepEqual(m.tools.booted(), [SIM]);
      interrupted(await further.signal('SIGTERM'), 143);
      assert.deepEqual(m.tools.booted(), []);
    }),

    // Source: the ask, "as it does when the id stays the same": there the last of these calls ends the simulator, and a lease from before them stays.
    ...[false, true].map((both) =>
      t.test(`SIGTERM to both, ${both ? 'the starter of the simulator first, under leases from before by two ids' : 'the second call first, which started the simulator under a lease from before the first'}: the last one shuts it down`, async () => {
        const m = machine();
        expectExit(await m.dibs('take', 'sim', '--run', 'x'), 0);
        renameDevices(m);
        if (both) expectExit(await m.dibs('take', 'warm-sim', '--run', 'x'), 0);
        const first = await waitingForEmulator(m, 'take', 'warm-emu', 'warm-sim', '--boot', '--run', 'x');
        const waiting = (calls: number) => m.until(`${calls} calls wait for the simulator`, () => m.tools.callLog().split('bootstatus').length > calls);
        m.tools.set('hang-bootstatus.txt');
        if (both) {
          emulatorReady(m);
          await waiting(1);
        }
        setInventory(m);
        const second = m.start('take', 'sim', '--boot', '--run', 'x');
        await waiting(both ? 2 : 1);
        const [early, last] = both ? [first, second] : [second, first];
        interrupted(await early.signal('SIGTERM'), 143);
        assert.deepEqual(m.tools.booted(), [SIM]);
        interrupted(await last.signal('SIGTERM'), 143);
        assert.deepEqual([await m.leases(), m.tools.booted()], [[['sim', 'x'], ...(both ? [['warm-sim', 'x']] : [])], []]);
      })),

    // Source: the ask, "as it does when the id stays the same". The take is answered with a lease that is older than the call that booted.
    t.test('SIGTERM after a take was answered with the simulator it had started, under a lease from before by another id: it stays on', async () => {
      const m = machine();
      expectExit(await m.dibs('take', 'sim', '--run', 'x'), 0);
      renameDevices(m);
      m.tools.set('hang-bootstatus.txt');
      const first = m.start('take', 'warm-sim', '--boot', '--run', 'x');
      await m.until('the first call waits for the simulator it started', () => m.tools.callLog().includes('bootstatus'));
      setInventory(m);
      expectExit(await m.dibs('take', 'sim', '--run', 'x'), 0);
      interrupted(await first.signal('SIGTERM'), 143);
      assert.deepEqual([await m.leases(), m.tools.booted()], [[['sim', 'x']], [SIM]]);
    }),

    // Source: the ask, a failed take --boot does not end a device its owner still holds. None of these calls has started this one.
    t.test('SIGTERM to both, after a give of one of the two leases from before on a simulator that ran already: it stays on under the other one', async () => {
      const m = machine();
      renameDevices(m);
      expectExit(await m.dibs('take', 'warm-sim', '--run', 'x'), 0);
      setInventory(m);
      expectExit(await m.dibs('take', 'sim', '--boot', '--run', 'x'), 0);
      const first = await waitingForEmulator(m, 'take', 'emu', 'sim', '--boot', '--run', 'x');
      expectExit(await m.dibs('take', 'sim', '--run', 'x'), 0);
      renameDevices(m);
      const second = m.start('take', 'warm-emu', 'warm-sim', '--boot', '--run', 'x');
      await m.bothWaitFor('emu', 'warm-emu');
      expectExit(await m.dibs('give', 'sim', '--run', 'x'), 0);
      interrupted(await first.signal('SIGTERM'), 143);
      interrupted(await second.signal('SIGTERM'), 143);
      assert.deepEqual([await m.leases(), m.tools.booted()], [[['warm-sim', 'x']], [SIM]]);
    }),

    // Source: a failed boot gave its lease back while its emulator still ran. The second call has only the serial of that emulator, which
    // adb lists until it has ended.
    t.test('SIGTERM, then another device of the call that also waited fails: the lease stays until the emulator has ended', async () => {
      const m = machine();
      const first = await waitingForEmulator(m, 'take', 'emu', '--boot', '--run', 'x');
      const second = m.start('take', 'emu', 'sim', '--boot', '--run', 'x');
      await m.bothWaitFor('emu');
      interrupted(await first.signal('SIGTERM'), 143);
      m.tools.set('fail-boot.txt');
      m.tools.set('slow-end.txt', '1500');
      emulatorReady(m);
      const lease = openRegistry(m.home).prepare("SELECT 1 FROM leases WHERE resource = 'emu'");
      await m.until('the lease is gone', () => !lease.get());
      assert.ok(m.now() >= Number(readFileSync(join(m.tools.state, `ending-${SERIAL}.txt`), 'utf8')));
      expectExit(await second.ended, 13);
      assert.deepEqual(m.tools.booted(), []);
    }),

    t.test('SIGTERM to the second call: the first one goes on and keeps its devices', async () => {
      const m = machine();
      const first = await waitingForEmulator(m, 'take', 'sim', 'emu', '--boot', '--run', 'x');
      const second = m.start('take', 'sim', 'emu', '--boot', '--run', 'x');
      await m.bothWaitFor('emu');
      interrupted(await second.signal('SIGTERM'), 143);
      emulatorReady(m);
      expectExit(await first.ended, 0);
      assert.deepEqual(await m.leases(), [['emu', 'x'], ['sim', 'x']]);
      assert.deepEqual([m.tools.booted(), Object.keys(m.tools.emus())], [[SIM], [SERIAL]]);
    }),

    t.test('SIGTERM: a dibs run keeps the simulator while its command runs, and gives it back at the end', async () => {
      const m = processMachine();
      const first = await waitingForEmulator(m, 'take', 'sim', 'emu', '--boot', '--run', 'x');
      const run = await runOf(m, 'sim');
      interrupted(await first.signal('SIGTERM'), 143);
      assert.deepEqual(await m.leases(), [['sim', 'x']]);
      assert.deepEqual(m.tools.booted(), [SIM]);
      await run.end();
      assert.deepEqual(await m.leases(), []);
      assert.deepEqual(m.tools.booted(), []);
    }),

    // Source: "a failed or signalled take --boot does not take back one that dibs adopt answered".
    t.test('SIGTERM: the simulator an adopt was answered with stays on and leased', async () => {
      const m = machine();
      const first = await waitingForEmulator(m, 'take', 'sim', 'emu', '--boot', '--run', 'x');
      expectExit(await m.dibs('adopt', 'sim', '--run', 'x'), 0);
      interrupted(await first.signal('SIGTERM'), 143);
      assert.deepEqual(await m.leases(), [['sim', 'x']]);
      assert.deepEqual([m.tools.booted(), m.tools.emus()], [[SIM], {}]);
    }),

    // Source: README, a call that fails leaves the devices that a second call of its owner got. After the ids changed places, the
    // adopt answers with a second lease, and the first call has its own.
    t.test('SIGTERM: the simulator an adopt was answered with stays on, also when its id changed places with the one of another owner', async () => {
      const m = machine();
      expectExit(await m.dibs('take', 'tab', '--run', 'a'), 0);
      const first = await waitingForEmulator(m, 'take', 'sim', 'emu', '--boot', '--run', 'x');
      swapIds(m);
      expectExit(await m.dibs('adopt', 'tab', '--run', 'x'), 0);
      interrupted(await first.signal('SIGTERM'), 143);
      assert.deepEqual([m.tools.booted(), m.tools.emus()], [[SIM], {}]);
      assert.deepEqual((await m.leases()).filter(([name]: string[]) => name === SIM), [[SIM, 'x']]);
    }),

    // Source: the take exited 0 although the run had shut its simulator down and given the lease back.
    ...(['sim', 'warm-sim'] as const).map((id) =>
      t.test(`SIGTERM after a dibs run left it the simulator of the run${id === 'sim' ? '' : ', which it took under its new id'}: nothing is left`, async () => {
        const m = processMachine();
        const run = await runOf(m, 'sim', '--boot');
        if (id !== 'sim') renameDevices(m);
        const emulator = id === 'sim' ? 'emu' : 'warm-emu';
        const take = await waitingForEmulator(m, 'take', id, emulator, '--boot', '--run', 'x');
        await run.end();
        assert.deepEqual((await m.leases()).sort(), [[emulator, 'x'], [id, 'x']].sort());
        assert.deepEqual(m.tools.booted(), [SIM]);
        interrupted(await take.signal('SIGTERM'), 143);
        assert.deepEqual(await m.leases(), []);
        assert.deepEqual([m.tools.booted(), m.tools.emus()], [[], {}]);
      })),

    // Source: README, a boot that fails shuts down what the call started. Left half booted, the device would pass for a ready one.
    ...[false, true].map((shared) =>
      t.test(`SIGTERM: the simulator it started under the lease of a dibs run without --boot is shut down, ${shared ? 'also when a take got that lease before' : 'and the run keeps the lease until its end'}`, async () => {
        const m = processMachine();
        const run = await runOf(m, 'sim');
        if (shared) expectExit(await m.dibs('take', 'sim', '--run', 'x'), 0);
        m.tools.set('hang-bootstatus.txt');
        const take = m.start('take', 'sim', '--boot', '--run', 'x');
        await m.until('simctl waits', () => m.tools.callLog().includes('bootstatus'));
        interrupted(await take.signal('SIGTERM'), 143);
        assert.deepEqual(m.tools.booted(), []);
        assert.deepEqual(await m.leases(), [['sim', 'x']]);
        await run.end();
        assert.deepEqual(await m.leases(), shared ? [['sim', 'x']] : []);
      })),

    t.test('a take or an adopt that comes while the ended call shuts the simulator down is busy, and a take --wait boots the simulator again', async () => {
      const m = processMachine();
      m.tools.set('hang-bootstatus.txt');
      m.tools.set('hold-shutdown.txt');
      const first = m.start('take', 'sim', '--boot', '--run', 'x');
      await m.until('simctl waits', () => m.tools.callLog().includes('bootstatus'));
      const ended = first.signal('SIGTERM');
      await m.until('the shutdown began', () => m.tools.callLog().includes('simctl shutdown'));
      expectExit(await m.dibs('take', 'sim', '--run', 'x'), 2);
      expectExit(await m.dibs('adopt', 'sim', '--run', 'x'), 2);
      const next = m.start('take', 'sim', '--boot', '--wait', '30', '--run', 'x');
      rmSync(join(m.tools.state, 'hang-bootstatus.txt'));
      rmSync(join(m.tools.state, 'hold-shutdown.txt'));
      interrupted(await ended, 143);
      expectExit(await next.ended, 0);
      assert.deepEqual(m.tools.booted(), [SIM]);
      assert.deepEqual(await m.leases(), [['sim', 'x']]);
    }),
  ]);
});
