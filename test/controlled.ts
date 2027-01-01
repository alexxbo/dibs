// The machine of machine.ts for the boot module (src/bootcall.ts): the calls run in this process, on the same stand-in state, and every
// wait and time limit runs on a clock that moves only while the test waits. No test on it depends on how fast this computer is.
// `dibs` covers take, give, adopt, reap and list, with the steps cli.ts takes around the boot module; cli.ts itself is covered by the
// tests that start a dibs process.
import assert from 'node:assert/strict';
import { appendFileSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { setImmediate as turn } from 'node:timers/promises';
import { parseArgs } from 'node:util';
import { bootCall } from '../src/bootcall.ts';
import type { BootIo, EmulatorProcess } from '../src/boot.ts';
import { buildCatalog, namesOf, taggedAs } from '../src/catalog.ts';
import { bootedSims, listeningPorts, runningEmulators } from '../src/devices.ts';
import { discoverEach, readText } from '../src/discover.ts';
import { EXIT, MachineError } from '../src/errors.ts';
import { Interrupted } from '../src/interrupt.ts';
import { loadInventory } from '../src/inventory.ts';
import { afterGive, bootRows, shutdownRows, thisProcess } from '../src/lifecycle.ts';
import { pathExists, processStart } from '../src/owner.ts';
import { adopt, answerCall, give, holdings, list, openRegistry, take, tx, type BootPlan, type Deps, type Lease, type Owner } from '../src/registry.ts';
import type { Run } from './helpers.ts';
import * as standIns from './fixtures/stand-ins.ts';
import { machine as processMachine } from './machine.ts';

type Sleeper = { at: number; done: () => void };

export function machine(...args: Parameters<typeof processMachine>) {
  const { home, tools } = processMachine(...args);
  const s = standIns.state(tools.bin);
  const avdHome = join(home, 'avd');
  writeFileSync(join(s.dir, 'lsof-callers.txt'), '0\n'); // who asked before; only calls that wait for a port are added
  // A date far from today's: a test that ages a record by the real clock then fails every time, not only on a slow computer.
  let clock = Date.parse('2001-01-01T00:00:00Z');
  const sleepers = new Set<Sleeper>();
  const wakes = new Map<AbortSignal, Sleeper>(); // what each call last slept on
  const killed = new Set<AbortSignal>();
  const nap = (ms: number, stop?: AbortSignal) => new Promise<void>((done, failed) => {
    if (stop && killed.has(stop)) return;
    const aborted = () => { sleepers.delete(sleeper); failed(stop!.reason); };
    const sleeper: Sleeper = { at: clock + ms, done: () => { sleepers.delete(sleeper); stop?.removeEventListener('abort', aborted); done(); } };
    if (stop?.aborted) return failed(stop.reason);
    stop?.addEventListener('abort', aborted, { once: true });
    sleepers.add(sleeper);
    if (stop) wakes.set(stop, sleeper);
  });
  // Lets every call run as far as it can, then wakes the next one that sleeps.
  const step = async () => {
    await turn();
    await turn();
    const next = [...sleepers].sort((a, b) => a.at - b.at)[0];
    if (!next) return;
    clock = Math.max(clock, next.at);
    next.done();
  };
  // Enough steps for the longest boot limit of these tests; a condition that never comes true ends here, not at a timeout of the runner.
  const until = async (what: string, done: () => boolean) => {
    for (let left = 20_000; left > 0; left--) {
      await turn();
      await turn();
      if (done()) return;
      await step();
    }
    assert.fail(`never happened: ${what}`);
  };

  // The emulator processes of this machine: `endsAt` is the time from which one has exited.
  const procs = new Map<string, { avd: string; id: number; endsAt: number; listed: boolean }>();
  let started = 0;
  const end = (serial: string) => {
    const p = procs.get(serial);
    if (p) p.endsAt = Math.min(p.endsAt, clock + Number(s.read('slow-exit.txt', '0')));
  };
  const settle = () => {
    for (const [serial, p] of [...procs]) {
      if (clock >= p.endsAt) writeFileSync(join(s.dir, `ended-${p.id}.txt`), '');
      else if (!p.listed && !s.has('hold-listing.txt')) {
        p.listed = true;
        rmSync(join(s.dir, `ending-${serial}.txt`), { force: true });
        s.saveEmus({ ...s.emus(), [serial]: p.avd });
      }
    }
  };
  const world: standIns.Machine = { bin: tools.bin, now: () => clock, avdHome, end, killCaller: () => assert.fail('a test of a killed dibs needs a process') };
  // The answer of a stand-in. A call is logged as it is asked, once, before it is held.
  const answer = (name: string, cmd: string, argv: string[], ok: number[]) => {
    settle();
    assert.ok(!s.held([cmd === 'xcrun' ? '' : `${cmd} `, argv.join(' ')].join('')) && !(standIns.isShutdown(argv) && s.shutdownHeld()), `${cmd} ${argv.join(' ')} is held: a synchronous tool call cannot be held in one process`);
    if (cmd === 'sandbox-exec') return '';
    const a = cmd === 'xcrun' ? standIns.xcrun(world, argv) : cmd === 'adb' ? standIns.adb(world, argv) : cmd === 'lsof' ? standIns.lsof(tools.bin, argv) : assert.fail(`no stand-in for ${cmd}`);
    const status = a.status ?? 0;
    if (!ok.includes(status)) throw new MachineError('probe-failed', `${name} probe failed: ${cmd} exited ${status}: ${a.err ?? ''}`, { tool: name, kind: 'failed' });
    return a.out ?? '';
  };
  const tool: BootIo['tool'] = (name, cmd, argv, ok) => {
    s.log([cmd, ...argv].join(' '));
    return answer(name, cmd, argv, ok);
  };
  const ask = (name: string, cmd: string, argv: string[], ok: number[], limitMs: number) => tool(name, cmd, argv, ok, limitMs);
  const emulators = (deadline?: number) => runningEmulators(deadline, undefined, ask);

  const bootIo = (stop: AbortSignal, id: number): BootIo => ({
    tool: (...args) => {
      if (args[1] === 'lsof') appendFileSync(join(s.dir, 'lsof-callers.txt'), `${id}\n`);
      return tool(...args);
    },
    // Only these can be held or hang: they are the tools that can take minutes, and `stop` ends them.
    slowTool: async (name, cmd, argv, ok, limitMs) => {
      const line = argv.join(' ');
      const deadline = clock + limitMs;
      s.log(`${cmd} ${line}`);
      while (s.held(line) || (line.startsWith('simctl bootstatus') && s.has('hang-bootstatus.txt'))) {
        if (clock >= deadline) throw new MachineError('probe-failed', `${name} probe timeout`, { tool: name, kind: 'timeout' });
        await nap(20, stop);
      }
      stop.throwIfAborted();
      return answer(name, cmd, argv, ok);
    },
    startEmulator: (argv, logPath): EmulatorProcess => {
      s.log(`emulator ${argv.join(' ')}`);
      assert.ok(!s.held(`emulator ${argv.join(' ')}`), 'a held emulator start needs a process');
      const serial = `emulator-${argv[argv.indexOf('-port') + 1]}`;
      const { out, exits } = standIns.emulatorStart(tools.bin, avdHome, argv);
      writeFileSync(logPath, out.map((l) => `${l}\n`).join(''));
      const proc = { avd: argv[argv.indexOf('-avd') + 1]!, id: ++started, endsAt: exits === null ? Infinity : clock, listed: false };
      if (exits === null) {
        procs.set(serial, proc);
        s.put(`pid-${serial}.txt`, String(proc.id));
        settle();
      }
      return { exited: () => clock >= proc.endsAt, kill: () => void (proc.endsAt = Math.min(proc.endsAt, clock)) };
    },
    sleep: (ms) => nap(ms, stop),
    nap: (ms) => nap(ms),
    block: (ms) => void (clock += ms),
    stop,
    now: () => clock,
    aqua: s.read('session.txt') === 'Aqua',
    emulatorBin: '',
  });

  // Call ids of processes that live until their call has ended. The test process is alive too: it holds the claims of a shutdown.
  const alive = new Map<number, string>();
  let pid = 1_000_000;
  const deps: Deps = {
    booted: (platforms, deadline) => bootedSims(platforms, deadline, undefined, ask),
    listening: (deadline) => listeningPorts(deadline, ask),
    emulators,
    pathExists,
    processStart: (id) => (id === process.pid ? processStart(id) : alive.get(id) ?? null),
    // Every call a millisecond later: the boot of a device is told apart by the time it was recorded.
    now: () => new Date(++clock).toISOString(),
  };

  const capabilities = (argv: string[]) => readFileSync(join(tools.bin, 'data', `caps-${basename(dirname(dirname(dirname(argv.at(-1)!))), '.simdevicetype')}.json`), 'utf8');
  const inventory = () => loadInventory(join(home, 'inventory.yaml'));
  const catalog = () => {
    const inv = inventory();
    if (inv.listed) return { ...inv, devices: buildCatalog(inv, []) };
    const found = discoverEach(['ios', 'android'], () => ({
      tool: (name, cmd, argv) => (cmd === 'emulator' ? 'Pixel_10\nMedium_Tablet\n' : cmd === 'plutil' ? capabilities(argv) : tool(name, cmd, argv, [0], 10_000)),
      readFile: readText,
      avdHome,
      emulatorBin: 'emulator',
      running: () => emulators(),
    }), true, true, () => false);
    return { ...inv, devices: buildCatalog(inv, found.devices) };
  };

  async function call(argv: string[], stop: AbortController, id: number): Promise<Run> {
    const { values, positionals: [cmd, ...words] } = parseArgs({
      args: argv, allowPositionals: true,
      options: { run: { type: 'string' }, checkout: { type: 'string' }, boot: { type: 'boolean' }, headless: { type: 'boolean' }, saved: { type: 'boolean' }, wait: { type: 'string' }, 'keep-booted': { type: 'boolean' } },
    });
    alive.set(id, 'stand-in');
    const self = `${id}:stand-in`;
    const owner: Owner = values.checkout === undefined ? { type: 'run', id: values.run! } : { type: 'checkout', id: values.checkout };
    const db = openRegistry(home);
    const io = bootIo(stop.signal, id);
    const boot = bootCall({ db, deps, io: () => io, stop: stop.signal, home, headless: !!values.headless, saved: !!values.saved, limits: () => inventory().limits });
    let stdout = '';
    const out = (v: unknown) => (stdout = JSON.stringify(v, null, 2));
    try {
      if (cmd === 'take') {
        boot.reapIdle(false);
        const inv = catalog();
        const plan: BootPlan = { limits: inv.limits, boot: !!values.boot, call: values.boot ? self : undefined, targets: [], rows: [], created: [], totalBytes: 2 ** 40 };
        assert.ok(!values.saved, 'take --saved needs a process');
        const leases = await boot.takeUntilStop(() => {
          plan.targets.length = plan.created.length = 0;
          boot.reapDue();
          return take(db, inv, owner, words, null, deps, plan);
        }, Number(values.wait ?? 0), () => clock);
        await boot.bootPlanned(plan, leases, (known) => {
          if (values.boot) answerCall(db, leases, self, known);
        });
        out({ leases, ...(values.boot && { booted: bootRows(db).filter((r) => plan.targets.some((t) => t.key === r.key)).map((r) => ({ resource: r.resource, platform: r.platform, serial: r.serial })) }) });
      } else if (cmd === 'give') {
        const reaped = boot.reapIdle(false);
        const inv = inventory();
        const read = () => inv;
        const booted = bootRows(db).map((r) => ({ ...r, resource: r.key }));
        const namesOfWord = (word: string) => (taggedAs(read, word) ?? [word]).flatMap((part) => {
          const held = holdings(db, owner).flatMap((h) => (h.resource === part && h.key ? [h.key] : []));
          return held.length ? held : namesOf(inv, booted, part);
        });
        thisProcess();
        const { given, claimed, names } = tx(db, () => {
          const leased = db.prepare('SELECT resource, key FROM leased_devices').all() as { resource: string; key: string }[];
          const given: Lease[] = give(db, owner, words, false, namesOfWord);
          const names = given.flatMap((l) => [l.resource, ...leased.filter((d) => d.resource === l.resource).map((d) => d.key)]);
          return { given, claimed: afterGive(db, given, !!values['keep-booted'], deps.now()), names };
        });
        const shut = [...reaped.filter((r) => r.ok && names.includes(r.resource)), ...(claimed.length ? shutdownRows(db, claimed, io, deps.now()) : [])];
        out({ leases: given, ...(shut.length && { shutdown: shut }) });
        if (shut.some((r) => !r.ok)) throw new MachineError('probe-failed', `could not shut down: ${shut.filter((r) => !r.ok).map((r) => `${r.resource} (${r.error})`).join('; ')}`, shut);
      } else if (cmd === 'adopt') out({ leases: [adopt(db, catalog(), owner, words[0]!, deps)] });
      else if (cmd === 'reap') out({ shutdown: boot.reapIdle(true) });
      else if (cmd === 'list') out({ leases: list(db, deps), pools: [] });
      else assert.fail(`controlled dibs has no ${cmd}`);
      return { code: 0, stdout, stderr: '' };
    } catch (e) {
      if (e instanceof assert.AssertionError) throw e;
      const err = e as MachineError | Interrupted;
      const error = err instanceof MachineError ? err.code : err instanceof Interrupted ? 'interrupted' : 'error';
      return {
        code: err instanceof MachineError ? EXIT[err.code] : err instanceof Interrupted ? err.exit : 1,
        stdout,
        stderr: JSON.stringify({ error, message: err.message, detail: (err as MachineError).detail }),
      };
    } finally {
      alive.delete(id);
      db.close();
    }
  }

  // A call starts at once and goes on as far as it can without the clock; whoever waits for it moves the clock.
  const start = (argv: string[]) => {
    const stop = new AbortController();
    let settled = false;
    const id = ++pid;
    const result = call(argv, stop, id).finally(() => (settled = true));
    result.catch(() => {});
    const ended = {
      then: <A = Run, B = never>(ok?: ((r: Run) => A | PromiseLike<A>) | null, failed?: ((e: unknown) => B | PromiseLike<B>) | null) =>
        until(`dibs ${argv.join(' ')} ends`, () => settled).then(() => result).then(ok, failed),
    } as Promise<Run>;
    return {
      ended,
      // SIGKILL: the call stops where it sleeps and its process is gone; it answers nothing.
      signal: (signal: ConstructorParameters<typeof Interrupted>[0] | 'SIGKILL'): Promise<Run> => {
        if (signal === 'SIGKILL') {
          killed.add(stop.signal);
          sleepers.delete(wakes.get(stop.signal)!);
          alive.delete(id);
          return Promise.resolve({ code: -1, stdout: '', stderr: '' });
        }
        stop.abort(new Interrupted(signal));
        return ended;
      },
    };
  };

  // The emulator processes, by the number the stand-in state knows each by.
  const proc = (id: number) => [...procs.values()].find((p) => p.id === id)!;
  return {
    home, tools, start, until,
    dibs: (argv: string[]) => start(argv).ended,
    now: () => clock,
    emulator: (serial = 'emulator-5554') => Number(s.read(`pid-${serial}.txt`)),
    alive: (id: number) => clock < proc(id).endsAt,
    crash: (id: number) => void (proc(id).endsAt = clock),
  };
}
