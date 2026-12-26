// Intent: `dibs run --take` holds its leases for the life of its command, kills the command's process group, and then gives back what it
// took and nothing that its owner took since.
// The tools are stateful stand-ins (stubLifecycle): no test boots a real simulator or emulator.
import assert from 'node:assert/strict';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { expectExit, isRunning, json, until } from './helpers.ts';
import { PRO_MAX, SE, calls, holders, machine } from './machine.ts';

test('run --take holds the lease and sets the device variables while the command runs, then gives and shuts down', async () => {
  const m = machine();
  const out = join(m.home, 'seen.txt');
  const r = await m.dibs(['run', '--take', 'ios:iphone', '--boot', '--run', 'a', '--', 'sh', '-c', `echo "$DIBS_DEVICE_${PRO_MAX.replace(/-/g, '_')}" > "${out}"`]);
  expectExit(r, 0);
  assert.equal(readFileSync(out, 'utf8').trim(), PRO_MAX);
  assert.deepEqual(json(await m.dibs(['list'])).leases, []);
  assert.deepEqual(m.tools.booted(), []);
  assert.deepEqual(calls(m, /simctl shutdown/), [`xcrun simctl shutdown ${PRO_MAX}`]);
});

test('run gives back only what it took, and the command exit code is its own', async () => {
  const m = machine();
  expectExit(await m.dibs(['take', 'port', '--run', 'a']), 0);
  expectExit(await m.dibs(['run', '--take', SE, '--run', 'a', '--', 'sh', '-c', 'exit 7']), 7);
  const held = json(await m.dibs(['list'])).leases.map((l: { resource: string }) => l.resource);
  assert.deepEqual(held, ['port:19000']);
});

test('run --take of a busy device fails with exit 2 before the command starts', async () => {
  const m = machine();
  expectExit(await m.dibs(['take', SE, '--run', 'b']), 0);
  const marker = join(m.home, 'ran.txt');
  expectExit(await m.dibs(['run', '--take', SE, '--run', 'a', '--', 'sh', '-c', `touch "${marker}"`]), 2);
  assert.equal(existsSync(marker), false);
});

// Source: a build tool left children behind that kept ports and devices busy after the run ended.
test('run kills the whole process group of its command when the command ends', async () => {
  const m = machine();
  const pidFile = join(m.home, 'child.pid');
  const r = await m.dibs(['run', '--take', 'port', '--run', 'a', '--', 'sh', '-c', `sleep 300 & echo $! > "${pidFile}"; exit 0`]);
  expectExit(r, 0);
  const pid = Number(readFileSync(pidFile, 'utf8'));
  assert.ok(pid > 1);
  await until('the background child of the command has ended', () => !isRunning(pid));
});

test('run needs a pool or a take', async () => {
  expectExit(await machine().dibs(['run', '--run', 'a', '--', 'true']), 1);
});

test('a failed boot under run exits 13, not 9: the teardown gives back only leases that are still held', async () => {
  const m = machine();
  m.tools.set('fail-boot.txt');
  const marker = join(m.home, 'ran.txt');
  const r = await m.dibs(['run', '--take', 'ios:iphone', '--boot', '--run', 'a', '--', 'sh', '-c', `touch "${marker}"`]);
  expectExit(r, 13);
  assert.equal(existsSync(marker), false);
});

// A command line of this dibs for a shell that `dibs run` starts. Paths are single-quoted: a checkout path may contain spaces.
const inner = (m: ReturnType<typeof machine>) => {
  const q = (v: string) => `'${v.replace(/'/g, `'\\''`)}'`;
  return `DIBS_HOME=${q(m.home)} ${q(process.execPath)} --disable-warning=ExperimentalWarning ${q(fileURLToPath(new URL('../src/cli.ts', import.meta.url)))}`;
};

test('a command that gives its own lease keeps its exit code under run', async () => {
  const m = machine();
  // && makes the exit code 5 prove that the inner give ran.
  const r = await m.dibs(['run', '--take', 'port', '--run', 'a', '--', 'sh', '-c', `${inner(m)} give --run a >/dev/null && exit 5; exit 99`]);
  expectExit(r, 5);
});

// Source: the end of a run ends what its command gave back and took again, for a fresh start, and nothing else that its owner took since.
const AGAIN: Record<string, (dibs: string) => string> = {
  take: (dibs) => `${dibs} give --run a && ${dibs} take ${SE} --boot --run a`,
  adopt: (dibs) => `${dibs} give --keep-booted --run a && ${dibs} adopt ${SE} --run a`,
  'a take inside a nested run': (dibs) => `${dibs} give --run a && ${dibs} run --take port --run a -- env ${dibs} take ${SE} --boot --run a`,
};
for (const [how, command] of Object.entries(AGAIN)) {
  test(`the end of run gives back and shuts down a device its command gave back and leased again by ${how}`, async () => {
    const m = machine();
    expectExit(await m.dibs(['run', '--take', SE, '--boot', '--run', 'a', '--', 'sh', '-c', command(inner(m))]), 0);
    assert.deepEqual(await holders(m), []);
    assert.deepEqual(m.tools.booted(), []);
  });
}

// Source of the case without a give: "the normal end of a dibs run does not take back a lease that another call of the same owner was answered with".
for (const [how, before] of [['took', []], ['gave back and took again', [['give', '--run', 'a']]]] as const) {
  test(`the end of run leaves a device its owner ${how} in another shell while the command ran`, async () => {
    const m = machine();
    const [runs, end] = [join(m.home, 'runs'), join(m.home, 'end')];
    const run = m.dibs(['run', '--take', SE, '--boot', '--run', 'a', '--', 'sh', '-c', `touch "${runs}"; until [ -e "${end}" ]; do sleep 0.05; done`]);
    try {
      await until('the command runs', () => existsSync(runs));
      for (const args of before) expectExit(await m.dibs([...args]), 0);
      expectExit(await m.dibs(['take', SE, '--boot', '--run', 'a']), 0);
    } finally {
      writeFileSync(end, '');
    }
    expectExit(await run, 0);
    assert.deepEqual(await holders(m), [`${SE} a`]);
    assert.deepEqual(m.tools.booted(), [SE]);
  });
}
