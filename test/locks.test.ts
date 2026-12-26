// Source: audit findings leases-7, cli-1 and leases-12: a slow probe must not refuse other calls, and a call that waits
// for the registry lock must not fail where waiting again would do.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { join } from 'node:path';
import { existsSync, writeFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { doctor } from '../src/doctor.ts';
import { adopt, openRegistry, take, type BootPlan, type Deps, type Owner } from '../src/registry.ts';
import { cli, cliHome, code, errorJson, expectExit, inv, json, setup, stubTools, until } from './helpers.ts';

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
    'booted android', 'booted ios', 'listening', // take --boot of an emulator
    'booted android', // adopt
    'booted ios,android', // doctor
  ].map((c) => `${c} free`));
});

// The record of a simulator dibs booted and nobody holds.
const idleRow = (db: DatabaseSync, bootedAt = '2026-11-16T00:00:00Z') =>
  db.prepare("INSERT OR REPLACE INTO booted (key, resource, platform, serial, port, booted_at, idle_since, due) VALUES (?, 'iphone-16', 'ios', NULL, NULL, ?, ?, 0)").run(IPHONE, bootedAt, bootedAt);

test('a take answers also when the boot records change under every probe', () => {
  let home = '';
  let probes = 0;
  const s = setup({
    booted: () => {
      probes++;
      if (lockIsFree(home)) other(home, (db) => idleRow(db, `2026-11-16T00:00:0${probes}Z`));
      return new Set([IPHONE]);
    },
  });
  home = s.home;

  idleRow(s.db);

  assert.equal(code(() => take(s.db, inv, run1, ['iphone-16'], null, s.deps)), 'ok');
  assert.equal(probes, 3, 'the third probe is made under the lock');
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
