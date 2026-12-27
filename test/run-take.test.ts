// Intent: `dibs run --take` holds its leases for the life of its command, kills the command's process group, and then gives back what it
// took and nothing that its owner took since. Its command gets the variables of every device its owner holds, whatever the run takes.
// The tools are stateful stand-ins (stubLifecycle): no test boots a real simulator or emulator.
import assert from 'node:assert/strict';
import type { ChildProcess } from 'node:child_process';
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { errorJson, expectExit, isRunning, json, until, watched, type Run } from './helpers.ts';
import { PRO_MAX, SE, calls, holders, machine, withBudget } from './machine.ts';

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

const deviceVars = (r: Run) => r.stdout.split('\n').filter((l) => /^DIBS_(DEVICE|SERIAL)_/.test(l)).sort();
const SE_VAR = `DIBS_DEVICE_7DFC7024_088F_46B6_80D2_15216D206FA6=${SE}`;

// Source: the audit of dibs found that a run started its command without some devices of its owner, and said nothing.
test('the command of run gets a device that its owner took and booted in another shell while the run booted', async () => {
  const m = machine();
  m.tools.set('hold.txt', 'simctl bootstatus\n');
  const run = m.dibs(['run', '--take', SE, '--boot', '--run', 'a', '--', 'env']);
  try {
    await until('the run waits for its simulator', () => calls(m, /simctl bootstatus/).length === 1);
    expectExit(await m.dibs(['take', 'Pixel_10', '--boot', '--headless', '--run', 'a']), 0);
  } finally {
    m.tools.set('hold.txt');
  }
  const r = await run;
  expectExit(r, 0);
  assert.deepEqual(deviceVars(r), [SE_VAR, 'DIBS_DEVICE_PIXEL_10=Pixel_10', 'DIBS_SERIAL_PIXEL_10=emulator-5554']);
});

// A run of owner a that waits for the simulator of b, while a takes an emulator in another shell.
const waitingRun = async (m: ReturnType<typeof machine>, flags: string[], command: string[]) => {
  expectExit(await m.dibs(['take', SE, '--run', 'b']), 0);
  let dibs!: ChildProcess;
  const run = watched(m.home, ['run', '--take', SE, '--wait', '60', ...flags, '--run', 'a', '--', ...command], { env: m.tools.env, spawned: (p) => (dibs = p) });
  await until('the run was refused and waits', () => run.refused() > 0);
  expectExit(await m.dibs(['take', 'Pixel_10', '--run', 'a']), 0);
  return { ended: run.ended, kill: () => dibs.kill('SIGTERM') };
};

test('the command of run --wait gets a device that its owner took in another shell while the run waited', async () => {
  const m = machine();
  const run = await waitingRun(m, [], ['env']);
  expectExit(await m.dibs(['give', '--run', 'b']), 0);
  const r = await run.ended;
  expectExit(r, 0);
  assert.deepEqual(deviceVars(r), [SE_VAR, 'DIBS_DEVICE_PIXEL_10=Pixel_10']);
});

// Source: the command of a run was told the emulator of another run, because a pin had moved to it. `phone` moves from the simulator to
// Pixel_10, or from Pixel_10 to the tablet of run b.
const pin = (m: ReturnType<typeof machine>, pins: string) => writeFileSync(join(m.home, 'inventory.yaml'), withBudget(`pin: {${pins}}\n`));

test('the command of run gets the device that its owner holds under a moved pin, not the one the pin has now', async () => {
  const m = machine('pin: {phone: Pixel_10}\n');
  expectExit(await m.dibs(['take', 'phone', '--run', 'a']), 0);
  expectExit(await m.dibs(['take', 'Medium_Tablet', '--run', 'b']), 0);
  pin(m, 'second: Pixel_10, phone: Medium_Tablet');
  const r = await m.dibs(['run', '--take', SE, '--run', 'a', '--', 'env']);
  expectExit(r, 0);
  assert.deepEqual(deviceVars(r), [SE_VAR, 'DIBS_DEVICE_SECOND=Pixel_10']);
});

// The run knows `phone` as the simulator, from its start. Its command gets the emulator too, and `phone` stays with the simulator only
// where the run itself leased that one under the name.
const MOVED_IN_WAIT: [string, string, string[]][] = [
  ['another device', SE, [SE_VAR, 'DIBS_DEVICE_PHONE=Pixel_10']],
  ['the same pin', 'phone', [`DIBS_DEVICE_PHONE=${PRO_MAX}`, 'DIBS_DEVICE_PIXEL_10=Pixel_10']],
];
for (const [what, wanted, vars] of MOVED_IN_WAIT) {
  test(`the command of run gets the new device of a pin that its owner took while the run waited for ${what}`, async () => {
    const m = machine();
    expectExit(await m.dibs(['take', SE, PRO_MAX, '--run', 'c']), 0); // before the pin, so that no lease of c has its name
    pin(m, `phone: ${PRO_MAX}`);
    const run = watched(m.home, ['run', '--take', wanted, '--wait', '60', '--run', 'a', '--', 'env'], { env: m.tools.env });
    await until('the run was refused and waits', () => run.refused() > 0);
    pin(m, 'phone: Pixel_10');
    expectExit(await m.dibs(['take', 'phone', '--run', 'a']), 0);
    expectExit(await m.dibs(['give', '--run', 'c']), 0);
    const r = await run.ended;
    expectExit(r, 0);
    assert.deepEqual(deviceVars(r), vars);
  });
}

// Source: the README on a signal before the command starts, with or without --boot.
test('a SIGTERM while run --take waits without --boot stops it as it stops a boot, and it leaves no lease', async () => {
  const m = machine();
  const run = await waitingRun(m, [], ['true']);
  run.kill();
  const r = await run.ended;
  expectExit(r, 143);
  assert.equal(errorJson(r).error, 'interrupted');
  assert.deepEqual(await holders(m), [`${SE} b`, 'Pixel_10 a']);
});

// Source: what a run leased goes back when it is stopped (README). The run looks up the emulator while it holds the simulator.
const DURING_LOOK: [string, string[], (m: ReturnType<typeof machine>, kill: () => void) => unknown, number, string][] = [
  ['a SIGTERM', [], (_, kill) => kill(), 143, 'interrupted'],
  ['a SIGTERM after a boot', ['--boot'], (_, kill) => kill(), 143, 'interrupted'],
  ['a give of its lease', [], async (m) => expectExit(await m.dibs(['give', SE, '--run', 'a']), 0), 13, 'boot-failed'],
];
for (const [what, flags, happens, exit, error] of DURING_LOOK) {
  test(`${what} while run looks up what its owner took meanwhile starts no command and leaves only the other lease`, async () => {
    const m = machine();
    const marker = join(m.home, 'ran.txt');
    const run = await waitingRun(m, flags, ['touch', marker]);
    const looks = () => calls(m, /^emulator -list-avds/).length;
    const before = looks();
    m.tools.set('hold.txt', 'emulator -list-avds\n');
    try {
      expectExit(await m.dibs(['give', '--run', 'b']), 0);
      await until('the run looks up the emulator', () => looks() > before);
      await happens(m, run.kill);
    } finally {
      m.tools.set('hold.txt');
    }
    const r = await run.ended;
    expectExit(r, exit);
    assert.equal(errorJson(r).error, error);
    assert.equal(existsSync(marker), false);
    assert.deepEqual(await holders(m), ['Pixel_10 a']);
    assert.deepEqual(m.tools.booted(), []);
  });
}

// Source: review of the second look; the error alone must tell a missing tool from a wrong name.
test('run --take of an emulator without adb says in its error that adb is missing', async () => {
  const m = machine();
  rmSync(join(m.tools.bin, 'adb'));
  const r = await m.dibs(['run', '--take', 'Pixel_10', '--run', 'a', '--', 'true']);
  expectExit(r, 3);
  assert.match(errorJson(r).message, /"Pixel_10" is not a known device \(android not listed: adb probe missing/);
});

// Source: the same audit; without adb nothing can name the emulator, and the command must not lose the simulator with it.
const NO_ADB: [string, (m: ReturnType<typeof machine>) => void, RegExp][] = [
  ['fails', (m) => m.tools.set('fail-adb.txt'), /android not listed: adb probe failed/],
  ['is missing', (m) => rmSync(join(m.tools.bin, 'adb')), /android not listed: adb probe missing/],
];
for (const [how, breakAdb, warning] of NO_ADB) {
  test(`a run that takes only a port keeps the simulator of its owner when adb ${how}, and names the platform it could not list`, async () => {
    const m = machine();
    expectExit(await m.dibs(['take', SE, 'Pixel_10', '--run', 'a']), 0);
    breakAdb(m);
    const r = await m.dibs(['run', '--take', 'port', '--run', 'a', '--', 'env']);
    expectExit(r, 0);
    assert.deepEqual(deviceVars(r), [SE_VAR]);
    assert.match(r.stderr, warning);
  });
}
