// Intent: a caller that ends `dibs run` with SIGTERM gets the slot and the leases back within a grace time, whatever the
// command does with the signal. Source: a build past its caller's timeout ignored SIGTERM and held its pool slot.
// Intent: SIGQUIT reaches the command too, and never ends dibs alone. Source: audit finding cli-17.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import type { DatabaseSync } from 'node:sqlite';
import { DEPTH_ENV, HELD_ENV } from '../src/pools.ts';
import { openRegistry } from '../src/registry.ts';
import { cli, cliHome, cliPath, expectExit, json, stubTools, TEST_RUNS, until, untilWritten } from './helpers.ts';

const DIBS = `"${process.execPath}" --disable-warning=ExperimentalWarning "${cliPath}"`;
// An ignored signal stays ignored across exec, so this is one process and its pid is the one in the file.
const STUBBORN = 'trap "" TERM; echo $$ > "$DIBS_HOME/pid"; exec sleep 300';

const NESTED = `${DIBS} run --pool build --run b -- sh -c '${STUBBORN}'`;

// The time README promises from SIGTERM to SIGKILL.
const GRACE_MS = 10_000;

// Well past the grace, so only a dibs that would wait for the command itself reaches it.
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

// Starts `dibs run <flags> -- sh -c <script>`, calls `launched` at once, then waits until the script has written a pid to
// $DIBS_HOME/pid.
async function start(flags: string[], script: string, launched?: (db: DatabaseSync, dibs: number) => void) {
  const home = cliHome('ports: {from: 19000, to: 19999}\npools: {build: 1}\n');
  const db = openRegistry(home);
  const p = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', cliPath, 'run', ...flags, '--run', 'a', '--', 'sh', '-c', script], {
    env: { ...process.env, ...stubTools({}).env, DIBS_HOME: home, MACHINE_HOME: home, [HELD_ENV]: '', [DEPTH_ENV]: '' },
    cwd: tmpdir(),
    stdio: ['ignore', 'ignore', 'inherit'],
  });
  const exited = new Promise<number | string>((res) => p.on('exit', (code, signal) => res(code ?? signal!)));
  launched?.(db, p.pid!);
  const file = join(home, 'pid');
  while (!existsSync(file) || !readFileSync(file, 'utf8').endsWith('\n')) {
    assert.equal(p.exitCode, null, 'dibs ended before its command started');
    await sleep(50);
  }
  const pid = Number(readFileSync(file, 'utf8'));
  let sent = Date.now();
  return {
    home,
    db,
    send: (sig: NodeJS.Signals) => {
      sent = Date.now();
      p.kill(sig);
    },
    // How dibs ended, or the text below after LIMIT_MS, and the time since the last signal (since the start with none).
    // A failing test leaves no process behind.
    end: async () => {
      const late = new AbortController();
      const code = await Promise.race([exited, sleep(LIMIT_MS, `still running after ${LIMIT_MS} ms`, { signal: late.signal })]);
      late.abort();
      const ms = Date.now() - sent;
      const survived = !(await gone(pid, 10_000)); // a killed orphan is there until launchd reaps it
      if (survived) process.kill(pid, 'SIGKILL');
      p.kill('SIGKILL');
      return { code, survived, ms };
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
    // Between the start of the command and dibs' next step is a registry write, which waits while another dibs has the lock.
    t.test('sent before dibs has recorded the command it started still ends the command', async () => {
      for (let recorded = true; recorded; ) {
        const r = await start(['--pool', 'build'], STUBBORN, (db, dibs) => {
          const slot = db.prepare('SELECT pid FROM pool_slots');
          for (const end = Date.now() + LIMIT_MS; !slot.get() && Date.now() < end; );
          db.exec('BEGIN IMMEDIATE');
          recorded = (slot.get() as { pid: number }).pid !== dibs; // too late for the lock to matter: start again
        });
        r.send('SIGTERM');
        r.db.exec('COMMIT');
        const { code, survived } = await r.end();
        assert.deepEqual({ code, survived }, { code: 137, survived: false });
      }
    }),

    // Source: README, "To stop a command early, send SIGTERM to dibs" - and the terminal's Ctrl-C and a closed terminal (SIGINT and
    // SIGHUP) reach the command only because dibs passes them on, since the command has its own process group.
    ...([['SIGINT', 130], ['SIGHUP', 129]] as const).map(([sig, code]) =>
      t.test(`${sig} reaches a command that does not ignore it, and its lease and slot go back`, async () => {
        const r = await start(['--pool', 'build', '--take', 'port'], 'echo $$ > "$DIBS_HOME/pid"; exec sleep 300');
        r.send(sig);
        const ended = await r.end();
        assert.deepEqual({ code: ended.code, survived: ended.survived }, { code, survived: false });
        assert.deepEqual(await held(r.home), { leases: [], pools: [] });
      }),
    ),

    t.test('ends a command that ignores it, and frees the slot and the lease', async () => {
      const r = await start(['--pool', 'build', '--take', 'port'], STUBBORN);
      r.send('SIGTERM');
      const { code, survived } = await r.end();
      assert.deepEqual({ code, survived }, { code: 137, survived: false });
      assert.deepEqual(await held(r.home), { leases: [], pools: [] });
    }),

    t.test('lets a command finish its clean-up, keeps its exit code and ends what the clean-up started', async () => {
      // A child that gets SIGTERM between its fork and its exec loses it to the shell's trap, so the shell waits for the file.
      const child = 'sh -c "echo > \\"$DIBS_HOME/child\\"; exec sleep 300" & while [ ! -s "$DIBS_HOME/child" ]; do sleep 0.05; done';
      const cleanUp = `sleep 4; ${child}; exit 7`;
      const r = await start(['--pool', 'build'], `trap '${cleanUp}' TERM; echo $$ > "$DIBS_HOME/pid"; while ${TEST_RUNS}; do sleep 0.1; done`);
      r.send('SIGTERM');
      const { code, survived, ms } = await r.end();
      assert.deepEqual({ code, survived }, { code: 7, survived: false });
      assert.ok(existsSync(join(r.home, 'child')));
      assert.ok(ms < GRACE_MS, `the new child got no SIGTERM: dibs took ${ms} ms`);
    }),

    t.test('ends the command of a nested dibs run before the outer run would kill the inner dibs', async () => {
      const r = await start(['--pool', 'build'], `${NESTED}; exit $?`);
      r.send('SIGTERM');
      const { survived, ms } = await r.end();
      assert.equal(survived, false);
      // An inner run that needs as long as the outer one wins or loses that race by chance.
      assert.ok(ms < GRACE_MS, `took ${ms} ms`);
    }),

    t.test('sent twice still ends a child that outlives the command, and gives the lease back', async () => {
      const r = await start(['--take', 'port'], `echo $$ > "$DIBS_HOME/shell"; sh -c '${STUBBORN}' & wait`);
      r.send('SIGTERM');
      assert.ok(await gone(Number(readFileSync(join(r.home, 'shell'), 'utf8')), 5000), 'the command itself ends on the first signal');
      r.send('SIGTERM');
      assert.equal((await r.end()).survived, false);
      assert.deepEqual((await held(r.home)).leases, []);
    }),

    // Not a signal from the caller: dibs sends SIGTERM to what its command leaves behind, and a nested run needs time to act on it.
    t.test('from an outer dibs run, whose command has ended, ends the command of a nested run left in the background', async () => {
      const r = await start(['--pool', 'build'], `${NESTED} & while [ ! -s "$DIBS_HOME/pid" ] && kill -0 $!; do sleep 0.05; done; exit 3`);
      const { code, survived } = await r.end();
      assert.deepEqual({ code, survived }, { code: 3, survived: false });
    }),
  ]);
});

test('SIGQUIT to dibs run', { concurrency: true }, async (t) => {
  await Promise.all([
    t.test('ends the command, and frees the slot and the lease', async () => {
      const r = await start(['--pool', 'build', '--take', 'port'], 'echo $$ > "$DIBS_HOME/pid"; exec sleep 300');
      r.send('SIGQUIT');
      const { code, survived } = await r.end();
      assert.deepEqual({ code, survived }, { code: 131, survived: false });
      assert.deepEqual(await held(r.home), { leases: [], pools: [] });
    }),

    // A JVM, so also a Gradle build, prints its threads on SIGQUIT and goes on.
    t.test('leaves a command that goes on after it with its slot and lease until it ends', async () => {
      const r = await start(['--pool', 'build', '--take', 'port'], `trap 'echo > "$DIBS_HOME/quit"' QUIT; echo $$ > "$DIBS_HOME/pid"; ${untilWritten('$DIBS_HOME/end')}; exit 7`);
      let during;
      let end;
      try {
        r.send('SIGQUIT');
        await until('the command gets SIGQUIT', () => existsSync(join(r.home, 'quit')));
        during = await held(r.home);
      } finally {
        writeFileSync(join(r.home, 'end'), ''); // before the wait: a command that a failing dibs left alone ends only on this
        end = await r.end();
      }
      assert.deepEqual([during.leases.length, during.pools.length], [1, 1]);
      assert.deepEqual({ code: end.code, survived: end.survived }, { code: 7, survived: false });
      assert.deepEqual(await held(r.home), { leases: [], pools: [] });
    }),
  ]);
});
