// Intent: `npm test` reports every test it ran and names each one that failed. Source: on Node 24.24.0 a loaded machine reported 39 of the 57
// tests of a file, with exit 0. Here the script of package.json runs in a copy of the project that has one test file.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { cpSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { scratch } from './helpers.ts';

const root = fileURLToPath(new URL('..', import.meta.url));

// `command` is a line of shell that calls `npm test`. A run that never ends fails after two minutes.
async function runIn(testFile: string, command: string) {
  const copy = scratch('dibs copy ');
  mkdirSync(join(copy, 'test'));
  for (const f of ['package.json', 'test/exit-when-written.ts']) cpSync(join(root, f), join(copy, f));
  writeFileSync(join(copy, 'test', 'only.test.ts'), testFile);
  // In a terminal the runner of this file asks for colours, which would end up in the output below.
  const env: NodeJS.ProcessEnv = { ...process.env, FORCE_COLOR: '0' };
  delete env.NODE_TEST_CONTEXT; // or the run answers as a file of this run does, not as a run of its own
  const p = spawn('bash', ['-o', 'pipefail', '-c', command], { cwd: copy, env, stdio: ['ignore', 'pipe', 'inherit'], detached: true, timeout: 120_000, killSignal: 'SIGKILL' });
  let out = '';
  p.stdout.setEncoding('utf8').on('data', (d) => (out += d));
  const closed = once(p, 'close');
  const [code] = await once(p, 'exit');
  // A run that did not end by itself leaves its processes, and they keep the pipe open.
  if (code === null) process.kill(-p.pid!, 'SIGKILL');
  await closed;
  return { copy, code, out };
}

test('npm test counts every test of a file that ends before the runner has read its report, and names the last one, which failed', async () => {
  const r = await runIn(readFileSync(new URL('./fixtures/queued-report.ts', import.meta.url), 'utf8'), 'npm test');
  assert.equal(r.code, 1, r.out);
  assert.match(r.out, /✖ the last test fails [^]*why it failed/, r.out);
  assert.equal(r.out.match(/^ℹ tests (\d+)$/m)?.[1], readFileSync(join(r.copy, 'ran'), 'utf8'), r.out);
});

test('npm test prints its summary to a pipe that is read late', async () => {
  // About 100 KB: more than a pipe holds, and less than what makes Node wait for the reader by itself.
  const file = `import { writeFileSync } from 'node:fs';
    import { test } from 'node:test';
    process.on('exit', () => writeFileSync('ended', ''));
    for (let i = 0; i < 1000; i++) test('x'.repeat(80) + i, () => {});`;
  // The second is for the runner to end after its test file. If it needs longer, this test cannot see the loss, but it does not fail.
  const r = await runIn(file, 'npm test | { until [ -e ended ]; do sleep 0.05; done; sleep 1; cat; }');
  assert.equal(r.code, 0, r.out.slice(-500));
  assert.match(r.out, /^ℹ tests 1000$/m, `the output ends with: ${r.out.slice(-500)}`);
});
