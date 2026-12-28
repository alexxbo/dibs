// A test file that ends while the runner has not read all of its report, as on a loaded machine. It leaves a timer open and writes to `ran` how
// many tests it ran.
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { test } from 'node:test';
import { setImmediate } from 'node:timers/promises';

const runner = process.ppid;
const resume = () => process.kill(runner, 'SIGCONT');
process.on('exit', resume);

test('fills the pipe to the paused runner', async (t) => {
  process.kill(runner, 'SIGSTOP');
  let ran = 2; // this test and the last one
  for (; process.stdout.writableLength === 0; ran++) {
    await t.test(`subtest ${ran}`, () => {});
    await setImmediate(); // the reporter writes between two turns of the event loop
  }
  writeFileSync('ran', String(ran));
});

test('the last test fails', () => {
  // A process that does not wait ends within a few turns. One that waits needs the runner back.
  let turns = 0;
  setInterval(() => ++turns === 20 && resume(), 10);
  assert.fail('why it failed');
});
