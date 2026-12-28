// Source: audit findings leases-7, cli-1 and leases-12: a slow probe must not refuse other calls, and a call that waits
// for the registry lock must not fail where waiting again would do.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { join } from 'node:path';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { doctor } from '../src/doctor.ts';
import { thisProcess } from '../src/lifecycle.ts';
import { adopt, openRegistry, take, type BootPlan, type Deps, type Owner } from '../src/registry.ts';
import { cli, cliHome, code, errorJson, expectExit, inv, json, scratch, setup, stubTools, until } from './helpers.ts';
import { machine } from './machine.ts';

const run1: Owner = { type: 'run', id: '101' };
const IPHONE = inv.devices[0]!.udid!;
const CLI_SIM = '5C1F0A7E-9B2D-4E61-8A34-2D7B90C1E4F5'; // `sim` of cliHome

// Another dibs on the same registry, which gives up on a taken write lock at once.
function other<T>(home: string, fn: (db: DatabaseSync) => T): T {
  const db = new DatabaseSync(join(home, 'leases.db'), { timeout: 0 });
  try {
    return fn(db);
  } finally {
    db.close();
  }
}
const lockIsFree = (home: string) => other(home, (db) => {
  try {
    db.exec('BEGIN IMMEDIATE; ROLLBACK');
    return true;
  } catch {
    return false;
  }
});

test('take, take --boot, adopt and doctor ask the probes while the registry is not locked', () => {
  let home = '';
  const free: string[] = [];
  const probe = (name: string) => free.push(`${name} ${lockIsFree(home) ? 'free' : 'locked'}`);
  let booted = new Set<string>();
  const s = setup({
    booted: (p) => (probe(`booted ${[...p]}`), booted),
    listening: () => (probe('listening'), new Set()),
  });
  home = s.home;
  const plan = (): BootPlan => ({ limits: { ...inv.limits, max_booted: 8, memory_budget_gb: 100 }, boot: true, targets: [], rows: [], created: [] });

  take(s.db, inv, run1, ['pixel-emu', 'port'], null, s.deps);
  take(s.db, inv, run1, ['iphone-16'], null, s.deps, plan()); // also asks the other platform, for the cap
  take(s.db, inv, run1, ['pixel-emu'], null, s.deps, plan()); // also asks the ports, for the console port
  booted = new Set(['pixel_avd_2']);
  adopt(s.db, inv, run1, 'pixel-emu-2', s.deps);
  doctor(s.db, inv, s.deps, false);

  assert.deepEqual(free.filter((f) => f.endsWith('locked')), []);
  assert.deepEqual(free, [
    'booted android', 'listening', // take
    'booted ios', 'booted android', // take --boot of a simulator
    'booted android', 'listening', 'booted ios', // take --boot of an emulator: the count for the cap comes last
    'booted android', // adopt
    'booted ios,android', // doctor
  ].map((c) => `${c} free`));
});

// The record of a simulator dibs booted and nobody holds.
const idleRow = (db: DatabaseSync, bootedAt = '2026-11-16T00:00:00Z') =>
  db.prepare("INSERT OR REPLACE INTO booted (key, resource, platform, serial, port, booted_at, idle_since, due) VALUES (?, 'iphone-16', 'ios', NULL, NULL, ?, ?, 0)").run(IPHONE, bootedAt, bootedAt);

// Source: the third probe was made under the write lock, for up to 12 s, and other dibs calls exited 11 meanwhile.
test('a take whose device other calls boot or shut down under every probe ends as busy and never probes under the lock', () => {
  let home = '';
  let probes = 0;
  const s = setup({
    booted: () => {
      probes++;
      other(home, (db) => idleRow(db, new Date(Date.UTC(2026, 10, 16) + probes).toISOString())); // fails at once on a locked registry
      return new Set([IPHONE]);
    },
  });
  home = s.home;
  idleRow(s.db);

  assert.equal(code(() => take(s.db, inv, run1, ['iphone-16'], null, s.deps)), 'busy');
  assert.equal(probes, 20);
  assert.deepEqual(s.db.prepare('SELECT * FROM leases').all(), []);
});

// Source: the ask itself, no probe or ps call holds the registry lock. The kill of a left-running emulator stays under it, for 2 s at most:
// the restarted one has the same serial, and a kill after the lock could end that.
test('CLI: dibs starts no tool while it holds the registry lock, but for the kill of an emulator it restarts', async () => {
  const m = machine('limits: {boot_timeout_sec: 60}\n');
  const bin = scratch('dibs watch ');
  const log = join(bin, 'tools.log');
  writeFileSync(log, '');
  // dibs does not wait for an emulator it starts (-avd), so that one can meet a later transaction of the same call.
  for (const tool of ['xcrun', 'adb', 'lsof', 'sandbox-exec', 'ps', 'emulator', 'launchctl']) {
    const real = tool === 'ps' ? '/bin/ps' : join(m.tools.bin, tool);
    const locked = `/usr/bin/sqlite3 -cmd '.timeout 0' "${join(m.home, 'leases.db')}" 'BEGIN IMMEDIATE' 2>&1`;
    writeFileSync(join(bin, tool), `#!/bin/sh\n[ "$1" = -avd ] && exec "${real}" "$@"\ncase "$(${locked})" in "") s=free ;; *locked*) s=locked ;; *) s=unknown ;; esac\necho "$s ${tool} $*" >> "${log}"\nexec "${real}" "$@"\n`, { mode: 0o755 });
  }
  const dibs = async (args: string[], exit = 0) => expectExit(await m.dibs(args, { PATH: `${bin}:${m.tools.env.PATH}` }), exit);
  // A registry with a process owner in each call: every sweep has a process to ask ps about.
  const db = openRegistry(m.home);
  db.prepare("INSERT INTO leases (resource, owner_type, owner_id, note, taken_at) VALUES ('port:19000', 'process', ?, NULL, ?)").run(thisProcess(), new Date().toISOString());

  await dibs(['take', 'Pixel_10', '--boot', '--run', 'a']);
  await dibs(['list']);
  await dibs(['give', '--run', 'a', '--keep-booted']);
  await dibs(['take', 'Pixel_10', '--boot', '--run', 'b']); // ends the emulator that run a left, and starts it again
  await dibs(['run', '--take', 'port', '--run', 'b', '--', 'true']);
  await dibs(['give', '--run', 'b', '--keep-booted']);
  const listed = readFileSync(join(m.tools.state, 'emus.json'), 'utf8');
  m.tools.set('emus.json', '{}'); // adb misses the emulator, whose console port is still in use
  m.tools.set('listening.txt', '5554\n');
  db.prepare("UPDATE booted SET booted_at = '2026-01-01T00:00:00Z' WHERE platform = 'android'").run();
  db.close();
  await dibs(['reap']);
  m.tools.set('emus.json', listed);
  m.tools.set('listening.txt');
  await dibs(['adopt', 'Pixel_10', '--run', 'c']);
  await dibs(['doctor']);
  await dibs(['prune']);
  await dibs(['give', '--run', 'c']); // shuts it down

  const seen = readFileSync(log, 'utf8').trim().split('\n');
  assert.deepEqual(seen.filter((l) => !l.startsWith('free ')), ['locked adb -s emulator-5554 emu kill']);
  for (const asked of [/^free ps /, /^free lsof /, /^free sandbox-exec /, /^free adb .*avd name/, /^free xcrun simctl list/, /^free adb .*emu kill/]) assert.ok(seen.some((l) => asked.test(l)), String(asked));
});

// Holds the write lock of the registries until `during` returns.
async function whileLocked(homes: string[], during: () => Promise<unknown>): Promise<void> {
  const holders = homes.map((h) => new DatabaseSync(join(h, 'leases.db')));
  for (const db of holders) db.exec('BEGIN IMMEDIATE');
  try {
    await during();
  } finally {
    for (const db of holders) {
      db.exec('ROLLBACK');
      db.close();
    }
  }
}
const sleep = (ms: number) => new Promise((res) => setTimeout(res, ms));

test('CLI: take --wait and give get through a lock that outlasts one wait, a take without --wait exits 11', async () => {
  const { env } = stubTools({ iosBooted: [CLI_SIM] });
  const home = cliHome();
  const booted = cliHome(); // with a boot record, so give also meets the lock in its reap of idle devices
  const run = (h: string, args: string[]) => cli(h, [...args, '--run', '1'], { env });
  expectExit(await run(home, ['take', 'phone']), 0);
  expectExit(await run(booted, ['take', 'phone']), 0);
  other(booted, (db) => db.prepare("INSERT INTO booted (key, resource, platform, booted_at, due) VALUES (?, 'sim', 'ios', '2999-01-01T00:00:00Z', 0)").run(CLI_SIM));

  let calls: ReturnType<typeof run>[] = [];
  await whileLocked([home, booted], async () => {
    calls = [run(home, ['give', 'phone']), run(home, ['take', 'port', '--wait', '60']), run(booted, ['give', 'phone'])];
    expectExit(await run(home, ['take', 'port']), 11);
    await sleep(2_000); // the calls started before it have used up their first wait too
  });
  for (const r of await Promise.all(calls)) expectExit(r, 0);
});

test('CLI: a registry that stays locked while the first call after an upgrade adds its tables exits 11', async () => {
  const home = cliHome();
  openRegistry(home).exec('DROP TABLE open_calls'); // a registry of dibs 0.2.1
  await whileLocked([home], async () => {
    const r = await cli(home, ['list']);
    expectExit(r, 11);
    assert.equal(errorJson(r).error, 'registry-locked');
  });
});

// Source: review of the same change; `run` gives back as `give` does, after a command that must not run twice.
test('CLI: the end of dibs run gets through a lock that outlasts one wait and keeps the exit code of the command', async () => {
  const { env } = stubTools({});
  const home = cliHome();
  const started = join(home, 'started');
  const go = join(home, 'go');
  const command = ['/bin/sh', '-c', ': > "$1"; i=0; while [ ! -e "$2" ] && [ $i -lt 300 ]; do sleep 0.1; i=$((i+1)); done; exit 7', 'sh', started, go];
  const call = cli(home, ['run', '--take', 'phone', '--run', '1', '--', ...command], { env });
  await until('the command runs', () => existsSync(started));
  await whileLocked([home], async () => {
    writeFileSync(go, '');
    await sleep(17_000); // past the first wait of the give, inside the second
  });
  expectExit(await call, 7);
  assert.deepEqual(json(await cli(home, ['list'], { env })).leases, []);
});
