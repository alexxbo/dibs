// Intent: a caller that ends `dibs run` with SIGTERM gets the slot and the leases back within a grace time, whatever the
// command does with the signal. Source: a build past its caller's timeout ignored SIGTERM and held its pool slot.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { DEPTH_ENV, HELD_ENV } from '../src/pools.ts';
import { cli, cliHome, cliPath, expectExit, json } from './helpers.ts';

const DIBS = `"${process.execPath}" --disable-warning=ExperimentalWarning "${cliPath}"`;
// An ignored signal stays ignored across exec, so this is one process and its pid is the one in the file.
const STUBBORN = 'trap "" TERM; echo $$ > "$DIBS_HOME/pid"; exec sleep 300';

// Well past the 10 s grace, so only a dibs that would wait for the command itself reaches it.
const LIMIT_MS = 25_000;

const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

async function gone(pid: number, withinMs: number) {
  for (const end = Date.now() + withinMs; Date.now() < end; await sleep(20)) if (!alive(pid)) return true;
  return false;
}

// Starts `dibs run <flags> -- sh -c <script>` and waits until the script has written a pid to $DIBS_HOME/pid.
async function start(flags: string[], script: string) {
  const home = cliHome('ports: {from: 19000, to: 19999}\npools: {build: 1}\n');
  const p = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', cliPath, 'run', ...flags, '--run', 'a', '--', 'sh', '-c', script], {
    env: { ...process.env, DIBS_HOME: home, MACHINE_HOME: home, [HELD_ENV]: '', [DEPTH_ENV]: '' },
    cwd: tmpdir(),
    stdio: 'ignore',
  });
  const exited = new Promise<number | string>((res) => p.on('exit', (code, signal) => res(code ?? signal!)));
  const file = join(home, 'pid');
  while (!existsSync(file) || !readFileSync(file, 'utf8').endsWith('\n')) {
    assert.equal(p.exitCode, null, 'dibs ended before its command started');
    await sleep(50);
  }
  const pid = Number(readFileSync(file, 'utf8'));
  return {
    home,
    pid,
    term: () => p.kill('SIGTERM'),
    // The exit code of dibs, or the text below after LIMIT_MS; a failing test leaves no process behind.
    end: async () => {
      const late = new AbortController();
      const code = await Promise.race([exited, sleep(LIMIT_MS, `still running after ${LIMIT_MS} ms`, { signal: late.signal })]);
      late.abort();
      const survived = !(await gone(pid, 2000)); // a killed orphan is there until launchd reaps it
      if (survived) process.kill(pid, 'SIGKILL');
      p.kill('SIGKILL');
      return { code, survived };
    },
  };
}

const held = async (home: string) => {
  const r = await cli(home, ['list']);
  expectExit(r, 0);
  return json(r);
};

// Each case waits for a grace to pass, so they run side by side.
test('SIGTERM to dibs run', { concurrency: true }, async (t) => {
  await Promise.all([
    t.test('ends a command that ignores it, and frees the slot and the lease', async () => {
      const r = await start(['--pool', 'build', '--take', 'port'], STUBBORN);
      r.term();
      assert.deepEqual(await r.end(), { code: 137, survived: false });
      assert.deepEqual(await held(r.home), { leases: [], pools: [] });
    }),

    t.test('lets a command finish its clean-up and keeps its exit code', async () => {
      const r = await start(['--pool', 'build'], `trap 'sleep 4; echo done > "$DIBS_HOME/cleaned"; exit 7' TERM; echo $$ > "$DIBS_HOME/pid"; while :; do sleep 0.1; done`);
      r.term();
      assert.deepEqual(await r.end(), { code: 7, survived: false });
      assert.ok(existsSync(join(r.home, 'cleaned')));
    }),

    t.test('ends the command of a nested dibs run before the outer run would kill the inner dibs', async () => {
      const r = await start(['--pool', 'build'], `${DIBS} run --pool build --run b -- sh -c '${STUBBORN}'; exit $?`);
      const sent = Date.now();
      r.term();
      assert.equal((await r.end()).survived, false);
      // The outer kill comes 10 s after the signal. An inner run that needs as long wins or loses that race by chance.
      const took = Date.now() - sent;
      assert.ok(took < 10_000, `took ${took} ms`);
    }),

    t.test('sent twice still ends a child that outlives the command, and gives the lease back', async () => {
      const r = await start(['--take', 'port'], `echo $$ > "$DIBS_HOME/shell"; sh -c '${STUBBORN}' & wait`);
      r.term();
      assert.ok(await gone(Number(readFileSync(join(r.home, 'shell'), 'utf8')), 5000), 'the command itself ends on the first signal');
      r.term();
      assert.equal((await r.end()).survived, false);
      assert.deepEqual((await held(r.home)).leases, []);
    }),
  ]);
});
