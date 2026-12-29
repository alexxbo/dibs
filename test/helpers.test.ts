// Intent: no stand-in emulator and no waiting script outlives the test run that started it. Source: six emulators were found running with
// parent 1 after test runs that were interrupted or had started two on one console port, and three scripts a day after runs that failed.
import assert from 'node:assert/strict';
import { type ChildProcessByStdio, execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Readable, Writable } from 'node:stream';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { cli, cliHome, expectExit, isRunning, json, scratch, stubLifecycle, until } from './helpers.ts';

const TWO_STAND_INS = fileURLToPath(new URL('./fixtures/two-stand-ins.ts', import.meta.url));

const ends: Record<string, (run: ChildProcessByStdio<Writable, Readable, null>) => void> = {
  'is interrupted': (run) => run.kill('SIGINT'),
  'ends by itself': (run) => run.stdin.end(),
};
for (const [how, end] of Object.entries(ends)) {
  test(`two stand-in emulators on one port are gone after a test run that ${how}`, async () => {
    // The fixture's scratch root sits inside this run's root: a SIGINT ends the fixture without its exit handler, and this run removes it.
    const run = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', TWO_STAND_INS], { stdio: ['pipe', 'pipe', 'inherit'], env: { ...process.env, TMPDIR: scratch('dibs fixture ') } });
    const exited = once(run, 'exit');
    const [line] = await Promise.race([once(run.stdout, 'data'), exited.then(() => assert.fail('the run ended before both stand-ins ran'))]);
    const pids: number[] = JSON.parse(String(line));
    try {
      assert.deepEqual(pids.map(isRunning), [true, true]);
      end(run);
      await exited;
      await until('both stand-ins are gone', () => !pids.some(isRunning));
    } finally {
      run.kill('SIGKILL');
      for (const pid of pids.filter(isRunning)) process.kill(pid, 'SIGKILL');
    }
  });
}

test('a script that waits for a file of its test ends when the test process is killed', async () => {
  const helpers = new URL('./helpers.ts', import.meta.url).href;
  const testProcess = `import { spawn } from 'node:child_process';
    const { scratch, untilWritten } = await import(${JSON.stringify(helpers)});
    console.log(spawn('/bin/sh', ['-c', untilWritten(scratch() + '/never')], { detached: true, stdio: 'ignore' }).pid);`;
  // This run removes the scratch root of the killed process, which sits inside its own.
  const run = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', '--input-type=module', '-e', testProcess], { stdio: ['ignore', 'pipe', 'inherit'], env: { ...process.env, TMPDIR: scratch('dibs fixture ') } });
  const [line] = await Promise.race([once(run.stdout, 'data'), once(run, 'exit').then(() => assert.fail('the test process ended before its script ran'))]);
  const script = Number(String(line));
  try {
    assert.equal(isRunning(script), true);
    run.kill('SIGKILL');
    await until('the script has ended', () => !isRunning(script));
  } finally {
    run.kill('SIGKILL');
    if (isRunning(script)) process.kill(script, 'SIGKILL');
  }
});

// Source: a draft of a test that listed an emulator by hand ended its own test runner.
test('the stand-in adb delists an emulator with no recorded process and does not signal its own process group', async () => {
  const m = stubLifecycle({ simctl: { devices: {} }, capabilities: {}, xctrace: '', avds: ['avd_one'] });
  m.set('emus.json', JSON.stringify({ 'emulator-5554': 'avd_one' }));
  // In a group of its own, so a signal to the group shows as adb's own end and not as the end of this test run.
  const adb = spawn(join(m.bin, 'adb'), ['-s', 'emulator-5554', 'emu', 'kill'], { stdio: 'ignore', detached: true });
  assert.deepEqual(await once(adb, 'exit'), [0, null]);
  assert.deepEqual(m.emus(), {});
});

// Source: with the Node of the test run in a folder with a space, 265 tests failed with a false "adb is not installed".
test('a stand-in tool runs when the path of the Node that runs the tests has a space', () => {
  const real = process.execPath;
  const spaced = join(scratch('dibs node '), 'node');
  symlinkSync(real, spaced);
  let m: ReturnType<typeof stubLifecycle>;
  process.execPath = spaced;
  try {
    m = stubLifecycle({ simctl: { devices: {} }, capabilities: {}, xctrace: '', avds: [] });
  } finally {
    process.execPath = real;
  }
  execFileSync(join(m.bin, 'adb'), ['version'], { stdio: 'ignore' });
  assert.equal(m.callLog(), 'adb version\n');
});

// A test that names no stand-ins must not ask the xcrun, adb, lsof and sandbox-exec of the machine.
test('a dibs call of a test finds stand-in tools and not those on the PATH of the test run, unless the test names a PATH', async () => {
  const bin = scratch('dibs machine ');
  const ran = join(bin, 'ran');
  for (const tool of ['xcrun', 'adb', 'lsof', 'sandbox-exec']) writeFileSync(join(bin, tool), `#!/bin/sh\necho ${tool} >> "${ran}"\nexit 2\n`, { mode: 0o755 });
  const before = process.env.PATH;
  const PATH = `${bin}:${before}`;
  process.env.PATH = PATH;
  try {
    const home = cliHome();
    expectExit(await cli(home, ['take', 'port', 'sim', 'emu', '--run', 'a']), 0);
    assert.equal(existsSync(ran), false);
    expectExit(await cli(home, ['take', 'port', '--run', 'b'], { env: { PATH } }), 8);
    assert.equal(existsSync(ran), true);
  } finally {
    process.env.PATH = before;
  }
});

// Source: as the command of `dibs run --take phone`, the suite failed, because dibs in a test saw the variables of that run. CI runs it in no run.
test('a test file that runs inside dibs run --take passes no variable of that run on', async () => {
  const helpers = new URL('./helpers.ts', import.meta.url).href;
  const script = `const seen = () => Object.keys(process.env).filter((k) => k.startsWith('DIBS_'));
    const given = seen();
    await import(${JSON.stringify(helpers)});
    console.log(JSON.stringify({ given, left: seen() }));`;
  const r = await cli(cliHome(), ['run', '--take', 'phone', '--run', 'a', '--', process.execPath, '--input-type=module', '-e', script]);
  expectExit(r, 0);
  const { given, left } = json(r);
  assert.ok(given.includes('DIBS_DEVICE_PHONE'), `the run gave its command only ${given}`);
  assert.deepEqual(left, ['DIBS_HOME']); // from this test, not from the run
});
