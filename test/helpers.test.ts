// Intent: no stand-in emulator outlives the test run that started it. Source: six of them were found running with parent 1
// after test runs that were interrupted or had started two on one console port.
import assert from 'node:assert/strict';
import { type ChildProcessByStdio, spawn } from 'node:child_process';
import { once } from 'node:events';
import type { Readable, Writable } from 'node:stream';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { until } from './helpers.ts';

const TWO_STAND_INS = fileURLToPath(new URL('./fixtures/two-stand-ins.ts', import.meta.url));

const running = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

const ends: Record<string, (run: ChildProcessByStdio<Writable, Readable, null>) => void> = {
  'is interrupted': (run) => run.kill('SIGINT'),
  'ends by itself': (run) => run.stdin.end(),
};
for (const [how, end] of Object.entries(ends)) {
  test(`two stand-in emulators on one port are gone after a test run that ${how}`, async () => {
    const run = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', TWO_STAND_INS], { stdio: ['pipe', 'pipe', 'inherit'] });
    const exited = once(run, 'exit');
    const [line] = await Promise.race([once(run.stdout, 'data'), exited.then(() => assert.fail('the run ended before both stand-ins ran'))]);
    const pids: number[] = JSON.parse(String(line));
    try {
      assert.deepEqual(pids.map(running), [true, true]);
      end(run);
      await exited;
      await until('both stand-ins are gone', () => !pids.some(running));
    } finally {
      run.kill('SIGKILL');
      for (const pid of pids.filter(running)) process.kill(pid, 'SIGKILL');
    }
  });
}
