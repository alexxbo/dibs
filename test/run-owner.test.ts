// Intent: outside git, a dibs run that outlives the script which started it keeps its lease until its command ends, and dibs calls
// made by that command see the run's leases. Source: that task, from audit finding leases-2: another owner took the device while the
// command still ran, and env, take and give inside a run acted for another owner than the run.
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { noteCommand, prune, take, type BootPlan } from '../src/registry.ts';
import { cli, cliHome, cliPath, errorJson, expectExit, inv, json, scratch, setup, stubLifecycle, untilWritten } from './helpers.ts';

const SIM = '7DFC7024-088F-46B6-80D2-15216D206FA6'; // a simulator of the recorded list
const INVENTORY = `ports: {from: 19000, to: 19999}
limits: {memory_budget_gb: 18}
devices:
  - {id: phone, platform: ios, type: physical, udid: 00008030-001A2B3C4D5E802E}
  - {id: phone2, platform: ios, type: physical, udid: 00008030-001A2B3C4D5E802F}
  - {id: phone3, platform: ios, type: physical, udid: 00008030-001A2B3C4D5E8030}
  - {id: sim, platform: ios, type: sim, udid: ${SIM}}
`;

const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

// Writes a file when the command starts, and runs until the test writes `end`. It ends by itself after a minute or so.
const HOLD = 'echo $$ > "$DIBS_HOME/started"; for i in $(seq 600); do [ -e "$DIBS_HOME/end" ] && exit; sleep 0.1; done';

function machine() {
  const home = cliHome(INVENTORY);
  const simctl = JSON.parse(readFileSync(fileURLToPath(new URL('./fixtures/simctl-list.json', import.meta.url)), 'utf8'));
  const tools = stubLifecycle({ simctl, capabilities: {}, xctrace: '', avds: [] });
  writeFileSync(join(tools.bin, 'dibs'), `#!/bin/sh\nexec "${process.execPath}" --disable-warning=ExperimentalWarning "${cliPath}" "$@"\n`, { mode: 0o755 });
  const plain = scratch('dibs plain ');
  const read = (file: string) => (existsSync(join(home, file)) ? readFileSync(join(home, file), 'utf8') : '');
  const dibs = (...args: string[]) => cli(home, args, { env: tools.env, cwd: plain });
  const running = () => Number(read('run'));
  return {
    home, tools, dibs, read,
    // Runs a script of its own shell outside git and answers with its pid once it has ended. `$DIBS_HOME/run` is to get the pid of the
    // dibs run it leaves behind.
    script: async (body: string, cwd = plain): Promise<number> => {
      const p = spawn('/bin/sh', ['-c', body], { cwd, stdio: 'ignore', env: { ...process.env, ...tools.env, DIBS_HOME: home, MACHINE_HOME: home, HOLD } });
      await once(p, 'exit');
      return p.pid!;
    },
    // Waits as long as the dibs run that was left behind goes on: a slow machine takes its time.
    until: async (what: string, done: () => boolean) => {
      while (!done()) {
        if (!alive(running())) assert.fail(`never happened: ${what}; the run ended: ${read('out')}`);
        await sleep(50);
      }
    },
    end: async () => {
      writeFileSync(join(home, 'end'), '');
      while (alive(running())) await sleep(50);
    },
    leases: async () => json(await dibs('list')).leases.map((l: { resource: string; owner_type: string; owner_id: string }) => [l.resource, l.owner_type, Number(l.owner_id.split(':')[0]) || l.owner_id]),
  };
}
const LEAVE = '> "$DIBS_HOME/out" 2>&1 & echo $! > "$DIBS_HOME/run"';
const started = (m: ReturnType<typeof machine>) => m.until('the command starts', () => m.read('started') !== '');

test('a dibs run outside git that outlives its script', { concurrency: true }, async (t) => {
  await Promise.all([
    t.test('keeps its lease and what its command took until the command ends, and no other lease of the script', async () => {
      const m = machine();
      const pid = await m.script(`dibs take phone3; dibs run --take phone -- sh -c 'dibs take phone2 && eval "$HOLD"' ${LEAVE}; while [ ! -e "$DIBS_HOME/started" ] && kill -0 $!; do sleep 0.1; done`);
      await started(m);
      assert.equal(alive(pid), false);
      assert.deepEqual(await m.leases(), [['phone', 'process', pid], ['phone2', 'process', pid]]);
      assert.deepEqual(json(await m.dibs('prune')).leases, []);
      const other = await m.dibs('take', 'phone', '--run', 'other');
      expectExit(other, 2);
      await m.end();
      assert.deepEqual(await m.leases(), []);
    }),

    t.test('that had ended before dibs asked for it: the run owns its leases itself, and shares them with no other such run', async () => {
      const m = machine();
      await m.script(`dibs run --take phone -- sh -c "$HOLD" ${LEAVE}`);
      await started(m);
      const [[resource, type, owner]] = await m.leases();
      assert.deepEqual([resource, type], ['phone', 'process']);
      assert.notEqual(owner, 1); // launchd, which would keep the lease for ever
      await m.script('dibs run --take phone -- touch "$DIBS_HOME/second" > "$DIBS_HOME/out2" 2>&1 &');
      await m.until('the second run answers', () => m.read('out2').includes('\n') || existsSync(join(m.home, 'second')));
      assert.equal(errorJson({ code: 0, stdout: '', stderr: m.read('out2') }).error, 'busy');
      await m.end();
      assert.deepEqual(await m.leases(), []);
    }),

    t.test('while it waited for a busy device: it gets the device and keeps it', async (t) => {
      const m = machine();
      t.after(() => writeFileSync(join(m.home, 'go'), '')); // or a failed wait leaves the script waiting, and the test file never ends
      expectExit(await m.dibs('take', 'phone', 'phone2', '--run', 'other'), 0);
      // dibs asks for a choice of devices only after it has looked at the ports: that look tells that it waits, and knows its script.
      const script = m.script(`dibs run --take 'phone|phone2' --take port --wait 60 -- sh -c "$HOLD" ${LEAVE}; ${untilWritten('$DIBS_HOME/go')}`);
      await m.until('the run waits', () => existsSync(join(m.tools.state, 'lsof-callers.txt')));
      writeFileSync(join(m.home, 'go'), '');
      const pid = await script;
      assert.deepEqual(await m.leases(), [['phone', 'run', 'other'], ['phone2', 'run', 'other']]);
      expectExit(await m.dibs('give', '--run', 'other'), 0);
      await started(m);
      assert.equal(alive(pid), false);
      assert.deepEqual(await m.leases(), [['phone', 'process', pid], ['port:19000', 'process', pid]]);
      await m.end();
      assert.deepEqual(await m.leases(), []);
    }),

    t.test('while its simulator booted: it keeps the lease, starts the command with it, and shuts the simulator down at the end', async () => {
      const m = machine();
      m.tools.set('hold.txt', 'simctl bootstatus');
      const pid = await m.script(`dibs run --take sim --boot -- sh -c 'echo "$DIBS_DEVICE_SIM" > "$DIBS_HOME/sim"; eval "$HOLD"' ${LEAVE}; while ! grep -q bootstatus "${m.tools.log}" && kill -0 $!; do sleep 0.1; done`);
      await m.until('the simulator boots', () => m.tools.callLog().includes('bootstatus'));
      assert.deepEqual(await m.leases(), [['sim', 'process', pid]]);
      expectExit(await m.dibs('take', 'sim', '--run', 'other'), 2);
      assert.equal(m.read('started'), '');
      m.tools.set('hold.txt');
      await started(m);
      assert.equal(m.read('sim').trim(), SIM);
      await m.end();
      assert.deepEqual(await m.leases(), []);
      assert.deepEqual(m.tools.booted(), []);
    }),
  ]);
});

test('dibs calls made by the command of a dibs run', { concurrency: true }, async (t) => {
  const repo = () => {
    const dir = scratch('dibs repo ');
    execFileSync('git', ['init', '-q'], { cwd: dir, stdio: 'ignore' });
    return realpathSync(dir);
  };
  type Env = { owner: { type: string; id: string }; devices: { id: string }[]; ports: unknown[] };
  const env = (m: ReturnType<typeof machine>, file: string) => JSON.parse(m.read(file)) as Env;

  await Promise.all([
    t.test('outside git see its leases, take them again and give them back', async () => {
      const m = machine();
      const pid = await m.script(`dibs run --take phone --take port -- sh -c 'dibs env > "$DIBS_HOME/env"; dibs take phone > "$DIBS_HOME/take"; dibs give phone > "$DIBS_HOME/give"; dibs list > "$DIBS_HOME/list"'; true`); // without the last word this shell becomes the dibs run
      const e = env(m, 'env');
      assert.equal(e.owner.type, 'process');
      assert.equal(Number(e.owner.id.split(':')[0]), pid);
      assert.deepEqual([e.devices.map((d) => d.id), e.ports.length], [['phone'], 1]);
      for (const file of ['take', 'give']) assert.deepEqual(JSON.parse(m.read(file)).leases.map((l: { resource: string }) => l.resource), ['phone'], file);
      assert.match(JSON.parse(m.read('list')).leases.map((l: { resource: string }) => l.resource).join(), /^port:\d+$/);
    }),

    t.test('outside git see the leases of a run with --run, also inside a nested run, but never act for the human without --human', async () => {
      const m = machine();
      await m.script(`dibs run --take phone --run ci -- dibs run --take phone2 -- sh -c 'dibs env > "$DIBS_HOME/env"'
        dibs run --take phone --human -- sh -c 'dibs env > "$DIBS_HOME/human"'`);
      const e = env(m, 'env');
      assert.deepEqual([e.owner, e.devices.map((d) => d.id)], [{ type: 'run', id: 'ci' }, ['phone', 'phone2']]);
      assert.equal(env(m, 'human').owner.type, 'process');
    }),

    // Without this a process that a run left behind would act on what its owner holds later.
    t.test('from a process that outlived the run do not act for its owner', async () => {
      const m = machine();
      // Its parent ends once it has left the group that dibs ends.
      const late = `use POSIX; pipe R, W; if (fork == 0) { POSIX::setsid(); close W; exec "sh", "-c", q{${untilWritten('$DIBS_HOME/go')}; dibs env > "$DIBS_HOME/env.tmp"; mv "$DIBS_HOME/env.tmp" "$DIBS_HOME/env"}; } close W; <R>;`;
      await m.script(`dibs run --take phone --run ci -- perl -e '${late}'; dibs take phone --run ci; touch "$DIBS_HOME/go"; ${untilWritten('$DIBS_HOME/env')}`);
      const e = env(m, 'env');
      assert.deepEqual([e.owner.type, e.devices], ['process', []]);
      assert.deepEqual(await m.leases(), [['phone', 'run', 'ci']]);
    }),

    // Source: README, "Inside git the owner is the worktree".
    t.test('inside a git worktree belong to that worktree, whoever owns the run', async () => {
      const m = machine();
      const other = repo();
      await m.script(`dibs run --take phone -- sh -c 'cd "${other}" && dibs env > "$DIBS_HOME/env"'`);
      const e = env(m, 'env');
      assert.deepEqual([e.owner, e.devices], [{ type: 'checkout', id: other }, []]);
    }),
  ]);
});

// Calls of one script outside git and of the runs it started. `end` ends the script (10) or a run (20, 21); `reuse` then gives its pid to
// another program.
function script() {
  const START = 'Tue Dec 22 10:00:00 2026';
  const live = new Map([10, 20, 21].map((pid) => [pid, START]));
  const { db, deps } = setup({ processStart: (pid) => live.get(pid) ?? null });
  const phone = (runs: string[], plan?: BootPlan, resource = 'iphone-real') => take(db, inv, { type: 'process', id: `10:${START}` }, [resource], null, { ...deps, runs }, plan);
  return {
    take: () => phone([]),
    commandTakes: (run: number, resource?: string) => phone([`${run}:${START}`], undefined, resource),
    run: (run: number, command?: number) => {
      const leases = phone([], { limits: inv.limits, boot: false, call: `${run}:${START}`, targets: [], created: [], rows: [] });
      if (command) noteCommand(db, leases, `${run}:${START}`, `${command}:${START}`);
    },
    end: (pid: number) => live.delete(pid),
    reuse: (pid: number) => live.set(pid, 'Tue Dec 22 11:30:00 2026'),
    swept: () => prune(db, deps).map((l) => l.resource),
  };
}

// The run's own process keeps the lease, not a note that it once ran: a dibs that was killed must not hold a device for ever.
test('a process lease whose owner has ended lives until the last run that uses it has ended', () => {
  const s = script();
  s.run(20);
  s.run(21);
  s.end(10);
  s.end(20);
  assert.deepEqual(s.swept(), []);
  s.end(21);
  assert.deepEqual(s.swept(), ['iphone-real']);
});

// The command was told that the device is its own: it must not lose it without a word.
for (const first of ['script', 'command']) {
  test(`a lease that both the script and the command of its run took lives until the run has ended, when the ${first} was first`, () => {
    const s = script();
    if (first === 'script') s.take();
    s.commandTakes(20);
    if (first === 'command') s.take();
    s.end(10);
    assert.deepEqual(s.swept(), []);
    s.end(20);
    assert.deepEqual(s.swept(), ['iphone-real']);
  });
}

// Source: README, "a reused pid does not count". ps is asked before the registry lock, only about the processes on record there: a run that
// is on record for nothing but what its command took must be among them.
test('what the command of a run took goes after that run has ended, also when another program has got its pid', () => {
  const s = script();
  s.commandTakes(20);
  s.end(10);
  s.end(20);
  s.reuse(20);
  assert.deepEqual(s.swept(), ['iphone-real']);
});

// A command goes on when its dibs gets SIGKILL: it leads a process group of its own.
test('what the command of a run took stays while that command runs, also when the dibs of the run was killed', async () => {
  const s = script();
  const command = spawn('sleep', ['30'], { detached: true, stdio: 'ignore' });
  try {
    s.run(20, command.pid);
    s.commandTakes(20, 'port');
    s.end(10);
    s.end(20);
    assert.deepEqual(s.swept(), []);
  } finally {
    command.kill('SIGKILL');
    await once(command, 'exit');
  }
  assert.deepEqual(s.swept(), ['iphone-real', 'port:19000']);
});
