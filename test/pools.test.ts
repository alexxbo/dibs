import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { validateInventory } from '../src/inventory.ts';
import { openRegistry } from '../src/registry.ts';
import { disk, slots, tryAcquire } from '../src/pools.ts';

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

test('pool timeout is an error with exit 5', async () => {
  const h = home();
  const holder = machine(h, ['run', '--pool', 'native-build', '--', node, '-e', 'setTimeout(()=>{},2500)']);
  await new Promise((r) => setTimeout(r, 700));
  assert.equal(await machine(h, ['run', '--pool', 'native-build', '--timeout', '0.5', '--', node, '-e', '']), 5);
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

test('slot stays busy while the command lives after dibs is SIGKILLed', async () => {
  const h = home();
  const p = spawn(node, ['--disable-warning=ExperimentalWarning', cli, 'run', '--pool', 'native-build', '--', node, '-e', 'setTimeout(()=>{},1500)'], {
    env: { ...process.env, DIBS_HOME: h, MACHINE_HOME: h, MACHINE_POOLS_HELD: '' },
    stdio: 'ignore',
  });
  await new Promise((r) => setTimeout(r, 600));
  p.kill('SIGKILL');
  await new Promise((r) => p.on('exit', r));
  const [s] = slots(openRegistry(h));
  assert.ok(s && s.pid !== p.pid, 'slot moved to the child and survives');
  await new Promise((r) => setTimeout(r, 1500));
  assert.equal(slots(openRegistry(h)).length, 0, 'freed after the child ends');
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
