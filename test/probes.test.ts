import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, writeFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { join } from 'node:path';
import { notGone, realBootIo } from '../src/boot.ts';
import { bootedSims, listeningPorts, runUntil } from '../src/devices.ts';
import { MachineError } from '../src/errors.ts';
import { list, take, tx } from '../src/registry.ts';
import { LSOF_NONE, alive, cli, code, cliHome, errorJson, expectExit, inv, scratch, setup, stubTools } from './helpers.ts';
import { emulatorSteps, holders, machine } from './machine.ts';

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

// A boot runs its tool through execFile, which reports the end of the time limit only as an end by SIGTERM.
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

// Source: a failed lsof read as "no port in use", so a take leased a port that another process may use. lsof exits 1 in both cases.
test('an lsof that found no listening port means none, also when macOS writes to its stderr', () => {
  const { bin } = stubTools({});
  assert.deepEqual([...withPath(bin, () => listeningPorts())], []);
  script(bin, 'lsof', `echo "lsof(12183) MallocStackLogging: could not tag MSL-related memory as no_footprint" >&2\n${LSOF_NONE}`);
  assert.deepEqual([...withPath(bin, () => listeningPorts())], []);
});

// What lsof 4.91 answers in a sandbox that denies it the list of processes.
const LSOF_DENIED = `echo "lsof: can't get PID byte count: Operation not permitted" >&2; exit 1`;

// Source: the same defect; a restart started an emulator although nobody knew that the old one had let go of its console port.
test('an lsof that fails with exit 1 is a probe error, and leaves an ending emulator not known to be gone', () => {
  const { bin } = stubTools({ xcrun: false });
  script(bin, 'lsof', LSOF_DENIED);
  assert.equal(withPath(bin, () => kind(() => listeningPorts())), 'probe-failed/failed');
  const emulator = { resource: 'pixel-emu', platform: 'android' as const, key: 'pixel_avd', serial: 'emulator-5554', port: 5554 };
  const why = withPath(bin, () => notGone(emulator, realBootIo('', new AbortController().signal)));
  assert.equal(why, "lsof probe failed: lsof exited 1: lsof: can't get PID byte count: Operation not permitted");
});

// Recorded in the sandbox of Claude Code 2.1.358 on macOS 27.3: it refuses another sandbox, and lsof 4.91 leaves out every process outside
// and says nothing about it. `inside` is what a process of the same sandbox listens on.
const sandboxed = (bin: string, o: { hides: boolean; inside?: string }) => {
  script(bin, 'sandbox-exec', 'echo "sandbox-exec: sandbox_apply: Operation not permitted" >&2; exit 71');
  const daemons = o.hides ? `echo "lsof: no command found for regex: ^(cfprefsd|distnoted|trustd|UserEventAgent)$"; exit 1` : `printf 'p928\\ncdistnoted\\nfcwd\\n'`;
  script(bin, 'lsof', `case " $* " in *" -c "*) ${daemons} ;; *) ${o.inside ? `printf 'p812\\nf9\\nn*:${o.inside}\\n'` : LSOF_NONE} ;; esac`);
};

// Source: in that sandbox a take leased a port on which a process outside listened.
test('an lsof that a sandbox keeps from seeing the processes outside is a probe error, also when it lists a port of the sandbox itself', () => {
  const { bin } = stubTools({ xcrun: false });
  sandboxed(bin, { hides: true });
  assert.equal(withPath(bin, () => kind(() => listeningPorts())), 'probe-failed/failed');
  const emulator = { resource: 'pixel-emu', platform: 'android' as const, key: 'pixel_avd', serial: 'emulator-5554', port: 5554 };
  assert.match(withPath(bin, () => notGone(emulator, realBootIo('', new AbortController().signal)))!, /this sandbox hides the processes outside it/);
  sandboxed(bin, { hides: true, inside: '8081' });
  assert.equal(withPath(bin, () => kind(() => listeningPorts())), 'probe-failed/failed');
});

// The sandboxes of Codex and Gemini CLI refuse another sandbox too, but lsof sees everything there.
test('a sandbox that hides nothing leaves the answer of lsof as it is', () => {
  const { bin } = stubTools({});
  sandboxed(bin, { hides: false });
  assert.deepEqual([...withPath(bin, () => listeningPorts())], []);
  sandboxed(bin, { hides: false, inside: '8081' });
  assert.deepEqual([...withPath(bin, () => listeningPorts())], [8081]);
});

test('CLI: in a sandbox that hides the processes outside, a take of a port or of an emulator to boot exits 8, leases nothing and starts nothing', async () => {
  const m = machine();
  sandboxed(m.tools.bin, { hides: true });
  for (const wanted of [['port'], ['Pixel_10', '--boot']]) {
    const r = await m.dibs(['take', ...wanted, '--run', 'a']);
    expectExit(r, 8);
    const e = errorJson(r);
    assert.deepEqual([e.error, e.detail], ['probe-failed', { tool: 'lsof', kind: 'failed' }]);
    assert.match(e.message, /run dibs outside the sandbox/);
  }
  assert.deepEqual([await holders(m), emulatorSteps(m)], [[], []]);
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

// Source: "the booted state is checked again under the write lock". The probe itself holds no lock (audit findings leases-7 and
// cli-1), so what is checked there is the boot record: the probe is asked again when dibs has booted or shut the device down.
test('a device that dibs shut down while the take probed is probed again, not refused', () => {
  let probes = 0;
  const { db, deps, home } = setup({
    booted: () => {
      if (probes++) return new Set();
      const reap = new DatabaseSync(join(home, 'leases.db'), { timeout: 0 });
      reap.exec('DELETE FROM booted'); // the shutdown of the idle device ends
      reap.close();
      return new Set([inv.devices[0]!.udid!]);
    },
  });
  db.prepare("INSERT INTO booted (key, resource, platform, booted_at, idle_since, due) VALUES (?, 'iphone-16', 'ios', '2026-11-16T00:00:00Z', '2026-11-16T00:00:00Z', 0)").run(inv.devices[0]!.udid!);

  assert.equal(code(() => take(db, inv, { type: 'run', id: '1' }, ['iphone-16'], null, deps)), 'ok');
  assert.equal(probes, 2);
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

// Source: audit finding leases-7; with 10 s for each tool, a call whose tools all hung took the sum of them to end.
test('the probes of one call share a budget, and a spent budget fails before any tool starts', () => {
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

// Source: audit findings cli-2 and cli-11: a probe ends at its limit, and a long answer is not a slow one.
test('a tool that ignores SIGTERM is ended at its limit all the same', () => {
  const bin = scratch('dibs stubborn ');
  script(bin, 'xcrun', "trap '' TERM; exec sleep 20");
  const started = Date.now();
  assert.equal(withPath(`${bin}:/bin`, () => kind(() => bootedSims(new Set(['ios']), undefined, 300))), 'probe-failed/timeout');
  assert.ok(Date.now() - started < 10_000);
});

test('a simctl answer over 1 MiB is read', () => {
  const bin = scratch('dibs big ');
  script(bin, 'xcrun', `head -c 2000000 /dev/zero | tr '\\0' ' '; echo '{"devices":{"iOS":[{"udid":"UDID-1","state":"Booted"}]}}'`);
  assert.deepEqual([...withPath(`${bin}:/usr/bin:/bin`, () => bootedSims(new Set(['ios'])))], ['UDID-1']);
});
