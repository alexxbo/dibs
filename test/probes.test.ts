import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, writeFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { join } from 'node:path';
import { bootedSims, listeningPorts, PROBE_BUDGET_MS, runUntil } from '../src/devices.ts';
import { MachineError } from '../src/errors.ts';
import { list, take, tx } from '../src/registry.ts';
import { alive, cli, code, cliHome, errorJson, expectExit, inv, scratch, setup, stubTools } from './helpers.ts';

const kind = (fn: () => unknown) => {
  try {
    fn();
  } catch (e) {
    if (e instanceof MachineError) return `${e.code}/${(e.detail as { kind: string }).kind}`;
    throw e;
  }
  return 'ok';
};

// PATH is swapped for the call: the probes read it when they start a tool.
function withPath<T>(path: string, fn: () => T): T {
  const before = process.env.PATH;
  process.env.PATH = path;
  try {
    return fn();
  } finally {
    process.env.PATH = before;
  }
}
const script = (dir: string, name: string, body: string) => {
  writeFileSync(join(dir, name), `#!/bin/sh\n${body}\n`);
  chmodSync(join(dir, name), 0o755);
};

// Source: "Probes fail closed: a missing adb or a simctl timeout is its own error, never 'nothing booted'".
test('a missing adb, a missing simctl and a missing lsof are probe errors, not an empty set', () => {
  const empty = scratch('dibs empty ');
  assert.equal(withPath(empty, () => kind(() => bootedSims(new Set(['android'])))), 'probe-failed/missing');
  assert.equal(withPath(empty, () => kind(() => bootedSims(new Set(['ios'])))), 'probe-failed/missing');
  assert.equal(withPath(empty, () => kind(() => listeningPorts())), 'probe-failed/missing');
});

test('xcrun without Xcode (exit 72, unable to find utility) is a missing tool', () => {
  const bin = scratch('dibs noxcode ');
  script(bin, 'xcrun', 'echo "xcrun: error: unable to find utility simctl" >&2; exit 72');
  assert.equal(withPath(`${bin}:/bin`, () => kind(() => bootedSims(new Set(['ios'])))), 'probe-failed/missing');
});

test('a simctl that does not answer in time is a timeout error', () => {
  const bin = scratch('dibs slow ');
  script(bin, 'xcrun', 'exec sleep 5');
  assert.equal(withPath(`${bin}:/bin`, () => kind(() => bootedSims(new Set(['ios']), undefined, 300))), 'probe-failed/timeout');
});

// Source: an audit that found no test of this path. A boot runs its tool through execFile, which reports the end of the time limit only as an end by SIGTERM.
test('a simctl that does not finish a boot in time is a timeout error', async () => {
  const bin = scratch('dibs slow boot ');
  script(bin, 'xcrun', 'exec sleep 5');
  const boot = withPath(`${bin}:/bin`, () => runUntil('simctl', 'xcrun', ['simctl', 'bootstatus', 'x', '-b'], [0], 300, new AbortController().signal));
  await assert.rejects(boot, { code: 'probe-failed', detail: { tool: 'simctl', kind: 'timeout' }, message: 'simctl probe timeout: xcrun simctl bootstatus x -b did not answer in 0.3s' });
});

test('a failing or garbled simctl, and an adb emulator without a name, are probe errors', () => {
  const bad = scratch('dibs bad ');
  script(bad, 'xcrun', 'echo not json');
  assert.equal(withPath(bad, () => kind(() => bootedSims(new Set(['ios'])))), 'probe-failed/failed');
  script(bad, 'xcrun', 'exit 3');
  assert.equal(withPath(bad, () => kind(() => bootedSims(new Set(['ios'])))), 'probe-failed/failed');
  script(bad, 'adb', `if [ "$1" = devices ]; then printf 'List of devices attached\\nemulator-5554\\tdevice\\n'; else exit 1; fi`);
  assert.equal(withPath(bad, () => kind(() => bootedSims(new Set(['android'])))), 'probe-failed/failed');
});

test('probes read only the platforms asked: iOS works on a Mac without adb', () => {
  const { bin } = stubTools({ iosBooted: ['B7E4D21A-3C58-4F09-9D6E-1A2F8C40B7D3'], adb: false });
  const only = `${bin}:/usr/bin:/bin`;
  assert.deepEqual([...withPath(only, () => bootedSims(new Set(['ios'])))], ['B7E4D21A-3C58-4F09-9D6E-1A2F8C40B7D3']);
});

test('adb lists the AVD names of running emulators and skips physical phones', () => {
  const { bin } = stubTools({ androidBooted: { 'emulator-5554': 'avd_one' }, xcrun: false });
  assert.deepEqual([...withPath(`${bin}:/usr/bin:/bin`, () => bootedSims(new Set(['android'])))], ['avd_one']);
});

test('lsof exit 1 with no output means no listening port, not an error', () => {
  const bin = scratch('dibs lsof ');
  script(bin, 'lsof', 'exit 1');
  assert.deepEqual([...withPath(bin, () => listeningPorts())], []);
});

test('a probe error stops the take and leases nothing, also for the resources that needed no probe', () => {
  const { db, deps } = setup({
    booted: () => {
      throw new MachineError('probe-failed', 'adb probe missing', { tool: 'adb', kind: 'missing' });
    },
  });
  assert.equal(kind(() => take(db, inv, { type: 'run', id: '1' }, ['iphone-real', 'pixel-emu'], null, deps)), 'probe-failed/missing');
  assert.deepEqual(list(db, alive), []);
});

// Source: "the booted state is checked again under the write lock".
test('the booted state is read while the write lock is held', () => {
  const { db, deps, home } = setup();
  const other = new DatabaseSync(join(home, 'leases.db'), { timeout: 0 });
  let locked = '';
  take(db, inv, { type: 'run', id: '1' }, ['iphone-16'], null, {
    ...deps,
    booted: () => {
      try {
        other.exec('BEGIN IMMEDIATE');
        other.exec('ROLLBACK');
      } catch (e) {
        locked = (e as Error).message;
      }
      return new Set();
    },
  });
  assert.match(locked, /locked/);
});

test('CLI: take of an Android emulator without adb exits 8 with the tool in the detail; an iOS take on the same PATH works', async () => {
  const home = cliHome();
  const { env } = stubTools({ adb: false });
  const bare = { PATH: `${env.PATH.split(':')[0]}:/bin` }; // stubs plus the shell tools they use: still no adb
  const a = await cli(home, ['take', 'emu', '--run', '1'], { env: bare });
  expectExit(a, 8);
  assert.deepEqual(errorJson(a), { error: 'probe-failed', message: errorJson(a).message, detail: { tool: 'adb', kind: 'missing' } });
  expectExit(await cli(home, ['take', 'sim', '--run', '1'], { env: bare }), 0);
});

// Source: the probes run under the write lock, which other callers wait 15 s for.
test('the probes of one call share a budget below the lock wait, and a spent budget fails before any tool starts', () => {
  assert.ok(PROBE_BUDGET_MS < 15_000);
  const bin = scratch('dibs ok ');
  script(bin, 'xcrun', `echo '{"devices":{}}'`);
  assert.equal(withPath(`${bin}:/bin`, () => kind(() => bootedSims(new Set(['ios']), Date.now() - 1))), 'probe-failed/timeout');
  assert.equal(withPath(`${bin}:/bin`, () => kind(() => bootedSims(new Set(['ios']), Date.now() + 5_000))), 'ok');
});

test('a take of a device another owner holds answers busy without running any probe', () => {
  let probes = 0;
  const { db, deps } = setup({ booted: () => (probes++, new Set()), listening: () => (probes++, new Set()) });
  take(db, inv, { type: 'run', id: '1' }, ['iphone-16'], null, deps);
  probes = 0;
  assert.equal(code(() => take(db, inv, { type: 'run', id: '2' }, ['port', 'iphone-16'], null, deps)), 'busy');
  assert.equal(probes, 0);
});

// Source: "Give each exit cause its own code": a writer that holds the lock longer than the wait is exit 11.
test('a registry another connection holds locked is registry-locked', () => {
  const { db, home } = setup();
  const waiter = new DatabaseSync(join(home, 'leases.db'), { timeout: 0 });
  db.exec('BEGIN IMMEDIATE');
  try {
    assert.equal(code(() => tx(waiter, () => 1)), 'registry-locked');
  } finally {
    db.exec('ROLLBACK');
  }
  assert.equal(tx(waiter, () => 1), 1);
});
