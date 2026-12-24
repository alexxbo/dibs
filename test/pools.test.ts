import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import { validateInventory } from '../src/inventory.ts';
import { openRegistry } from '../src/registry.ts';
import { DEPTH_ENV, HELD_ENV, disk, killGroup, runInPool, slots, tryAcquire } from '../src/pools.ts';
import { until } from './helpers.ts';

const cli = fileURLToPath(new URL('../src/cli.ts', import.meta.url));
const node = process.execPath;

function home() {
  const h = mkdtempSync(join(tmpdir(), 'dibs pools '));
  writeFileSync(
    join(h, 'inventory.yaml'),
    'ports: {from: 19000, to: 19999}\npools: {native-build: 1, test: 2}\ndisk: {dispatch_min_gb: 40, run_min_gb: 15}\n',
  );
  return h;
}

const machine = (h: string, args: string[]) =>
  new Promise<number>((res) => {
    const p = spawn(node, ['--disable-warning=ExperimentalWarning', cli, ...args], {
      env: { ...process.env, DIBS_HOME: h, MACHINE_HOME: h, MACHINE_POOLS_HELD: '' },
      stdio: 'ignore',
    });
    p.on('exit', (c) => res(c ?? -1));
  });

// A command that logs its start and end time, so the test can count overlaps.
const job = (log: string, ms: number) => [
  node,
  '-e',
  `const f=require('fs');f.appendFileSync(${JSON.stringify(log)},'s '+Date.now()+'\\n');setTimeout(()=>f.appendFileSync(${JSON.stringify(log)},'e '+Date.now()+'\\n'),${ms})`,
];

// A command that runs until the test calls endHold, so no step of a test races its end. It ends by itself after a minute
// or so, which leaves nothing behind when the test process is killed.
const HOLD = ['sh', '-c', 'for i in $(seq 600); do [ -e "$DIBS_HOME/end" ] && exit; sleep 0.1; done'];
const endHold = (h: string) => writeFileSync(join(h, 'end'), '');

const maxOverlap = (log: string) => {
  const ev = readFileSync(log, 'utf8').trim().split('\n').map((l) => l.split(' ')).map(([k, t]) => ({ k, t: Number(t) }));
  ev.sort((a, b) => a.t - b.t || (a.k === 'e' ? -1 : 1));
  let cur = 0, max = 0;
  for (const e of ev) max = Math.max(max, (cur += e.k === 's' ? 1 : -1));
  return max;
};

test('third command of pool test (N=2) waits for a free slot', async () => {
  const h = home();
  const log = join(h, 'log');
  const codes = await Promise.all([1, 2, 3].map((i) => machine(h, ['run', '--pool', 'test', '--run', String(i), '--', ...job(log, 700)])));
  assert.deepEqual(codes, [0, 0, 0]);
  assert.equal(maxOverlap(log), 2);
  assert.equal(slots(openRegistry(h)).length, 0, 'slots are freed');
});

// Source: README, exit code 5.
test('pool timeout is an error with exit 5', async () => {
  const h = home();
  const db = openRegistry(h);
  const holder = machine(h, ['run', '--pool', 'native-build', '--', ...HOLD]);
  try {
    await until('the holder has the slot', () => slots(db).length === 1);
    assert.equal(await machine(h, ['run', '--pool', 'native-build', '--timeout', '0.5', '--', node, '-e', '']), 5);
  } finally {
    endHold(h);
  }
  assert.equal(await holder, 0);
});

test('nested dibs run of the same pool does not deadlock and keeps the exit code', async () => {
  const h = home();
  const inner = ['--disable-warning=ExperimentalWarning', cli, 'run', '--pool', 'native-build', '--timeout', '2', '--', node, '-e', 'process.exit(7)'];
  assert.equal(await machine(h, ['run', '--pool', 'native-build', '--timeout', '2', '--', node, ...inner]), 7);
});

test('unknown pool is refused; no command is a usage error', async () => {
  assert.equal(await machine(home(), ['run', '--pool', 'nope', '--', 'true']), 3);
  assert.equal(await machine(home(), ['run', '--pool', 'test', '--']), 1);
});

// Source: README, `dibs run` holds the pool slot for as long as the command runs.
test('slot stays busy while the command lives after dibs is SIGKILLed', async () => {
  const h = home();
  const db = openRegistry(h);
  const p = spawn(node, ['--disable-warning=ExperimentalWarning', cli, 'run', '--pool', 'native-build', '--', ...HOLD], {
    env: { ...process.env, DIBS_HOME: h, MACHINE_HOME: h, MACHINE_POOLS_HELD: '' },
    stdio: 'ignore',
  });
  const exited = new Promise((r) => p.on('exit', r));
  try {
    // dibs holds the slot itself until the command has started. Killed before that, it takes the slot with it.
    await until('the slot moves to the command', () => slots(db).some((s) => s.pid !== p.pid));
    p.kill('SIGKILL');
    await exited;
    assert.equal(slots(db).length, 1, 'the slot survives dibs');
  } finally {
    endHold(h);
  }
  await until('the slot is freed after the command ends', () => slots(db).length === 0);
});

// Source: a review of `dibs run` found that a registry locked for 15 s at the start of the command freed its port and slot
// for the next holder while the command ran on.
test('when the slot cannot move to the started command, that command ends before the leases go back', async () => {
  const h = home();
  const db = openRegistry(h);
  const other = openRegistry(h);
  db.exec('PRAGMA busy_timeout = 200'); // openRegistry waits 15 s
  // pgrep finds the marker in the arguments as soon as spawn returns, before the script has run a line.
  const marker = `dibs-locked-${process.pid}`;
  const cmd = ['sh', '-c', 'trap "" TERM; sleep 300; :', marker];
  const running = () => spawnSync('pgrep', ['-f', marker], { encoding: 'utf8' }).stdout.split('\n').filter(Boolean).map(Number);
  const inv = validateInventory({ pools: { test: 1 } });
  let atGiveBack: number[] | undefined;
  const env = { [HELD_ENV]: process.env[HELD_ENV], [DEPTH_ENV]: process.env[DEPTH_ENV] };
  Object.assign(process.env, { [HELD_ENV]: '', [DEPTH_ENV]: '3' }); // three runs deep, the grace is 1.25 s
  try {
    const run = runInPool(db, inv, 'test', { type: 'run', id: 'a' }, cmd, 0, {
      setup: async () => {
        other.exec('BEGIN IMMEDIATE');
        return {};
      },
      teardown: async () => {
        atGiveBack = running();
        other.exec('COMMIT');
      },
    });
    await assert.rejects(run, { code: 'registry-locked' });
    assert.deepEqual(atGiveBack, []);
    assert.deepEqual(slots(db), []);
  } finally {
    for (const [name, value] of Object.entries(env)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    for (const pid of running()) process.kill(-pid, 'SIGKILL'); // a failing test leaves no process behind
  }
});

// Source: on a loaded Mac dibs ended an emulator and exited while the emulator was still exiting.
// macOS has a process in that state from its end until its parent reads it, so a busy parent keeps it there.
test('killGroup returns only when a process that is exiting is gone', { concurrency: true }, async (t) => {
  const exiting = async (script: string) => {
    const busyParent = `const c = require('node:child_process').spawn('sh', ['-c', ${JSON.stringify(script)}], { detached: true, stdio: ['ignore', 'inherit', 'ignore'] });
      const block = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
      const running = () => { try { return process.kill(-c.pid, 0); } catch { return false; } };
      while (running()) block(5);
      block(250);`;
    const parent = spawn(node, ['-e', busyParent], { stdio: ['ignore', 'pipe', 'inherit'] });
    const pid = Number((await once(parent.stdout, 'data'))[0]);
    await killGroup(pid, 3000);
    assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' });
  };
  await Promise.all([
    t.test('after SIGTERM', () => exiting('echo $$; exec sleep 300')),
    t.test('after SIGKILL', () => exiting('trap "" TERM; echo $$; exec sleep 300')),
  ]);
});

test('command killed by a signal exits 128 + signo', async () => {
  assert.equal(await machine(home(), ['run', '--pool', 'test', '--', node, '-e', 'process.kill(process.pid,"SIGTERM")']), 143);
});

test('slot of a dead holder is freed', () => {
  const h = home();
  const db = openRegistry(h);
  const inv = validateInventory({ ports: { from: 19000, to: 19001 }, pools: { 'native-build': 1 }, disk: { dispatch_min_gb: 40, run_min_gb: 15 } });
  const human = { type: 'human' as const, id: 'human' };
  assert.ok(tryAcquire(db, inv, 'native-build', human, 999_999, 'xcodebuild', () => true));
  assert.equal(tryAcquire(db, inv, 'native-build', human, 1, 'gradle', () => true), false);
  assert.ok(tryAcquire(db, inv, 'native-build', human, 1, 'gradle', (pid) => pid !== 999_999));
});

test('disk reports free space against the thresholds', () => {
  const inv = validateInventory({ ports: { from: 19000, to: 19001 }, disk: { dispatch_min_gb: 0, run_min_gb: 0 } });
  const d = disk(inv, tmpdir());
  assert.ok(d.free_gb > 0 && d.dispatch_ok && d.run_ok);
  const high = disk(validateInventory({ ports: { from: 19000, to: 19001 }, disk: { dispatch_min_gb: 1e9, run_min_gb: 1e9 } }), tmpdir());
  assert.equal(high.dispatch_ok, false);
  assert.equal(high.run_ok, false);
});

test('inventory: bad pool size and a bad disk order are errors; a missing disk or ports section takes the defaults', () => {
  const base = { ports: { from: 19000, to: 19001 }, disk: { dispatch_min_gb: 40, run_min_gb: 15 } };
  assert.throws(() => validateInventory({ ...base, pools: { test: 0 } }), /pool test/);
  assert.deepEqual(validateInventory({ ports: base.ports }).disk, { dispatch_min_gb: 40, run_min_gb: 15 });
  assert.deepEqual(validateInventory({}).ports, { from: 19000, to: 19999 });
  assert.throws(() => validateInventory({ ...base, disk: { dispatch_min_gb: 40 } }), /disk/);
  assert.throws(() => validateInventory({ ...base, disk: { dispatch_min_gb: 10, run_min_gb: 15 } }), /run_min_gb/);
});
