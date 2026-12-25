import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import { endRun, give, openRegistry, take } from '../src/registry.ts';
import { inv, scratch, setup } from './helpers.ts';

// The v2 file exactly as the previous release wrote it, with live leases of every owner type.
function writeV2(home: string, withSlots = true) {
  const db = new DatabaseSync(join(home, 'leases.db'));
  db.exec(`PRAGMA journal_mode = WAL;
    CREATE TABLE leases (resource TEXT PRIMARY KEY, owner_type TEXT NOT NULL CHECK (owner_type IN ('run', 'checkout', 'human')),
      owner_id TEXT NOT NULL, note TEXT, taken_at TEXT NOT NULL);
    INSERT INTO leases VALUES ('ios-sim', 'run', '4711', NULL, '2026-12-20T10:00:00Z');
    INSERT INTO leases VALUES ('android-emu', 'checkout', '/Users/x/wt 1', 'dev', '2026-12-20T11:00:00Z');
    INSERT INTO leases VALUES ('port:19000', 'human', 'human', 'manual', '2026-12-20T12:00:00Z');`);
  if (withSlots) {
    db.exec(`CREATE TABLE pool_slots (pool TEXT NOT NULL, pid INTEGER NOT NULL, owner_type TEXT NOT NULL CHECK (owner_type IN ('run', 'checkout', 'human')),
      owner_id TEXT NOT NULL, command TEXT NOT NULL, started_at TEXT NOT NULL, PRIMARY KEY (pool, pid));
      INSERT INTO pool_slots VALUES ('test', 4242, 'run', '4711', 'npm test', '2026-12-20T10:00:00Z');
      PRAGMA user_version = 2;`);
  } else db.exec('PRAGMA user_version = 1');
  db.close();
}

const leaseRows = (home: string) => {
  const db = openRegistry(home);
  const rows = db.prepare('SELECT * FROM leases ORDER BY resource').all();
  const slots = db.prepare('SELECT * FROM pool_slots').all();
  const version = (db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version;
  db.close();
  return { rows, slots, version };
};

// Source: "migrate the registry to the current schema without losing live leases".
test('a v2 registry opens as v4 with every lease and pool slot intact', () => {
  const home = scratch();
  writeV2(home);
  const { rows, slots, version } = leaseRows(home);
  assert.equal(version, 4);
  assert.deepEqual(rows.map((r) => ({ ...r })), [
    { resource: 'android-emu', owner_type: 'checkout', owner_id: '/Users/x/wt 1', note: 'dev', taken_at: '2026-12-20T11:00:00Z', base_port: null },
    { resource: 'ios-sim', owner_type: 'run', owner_id: '4711', note: null, taken_at: '2026-12-20T10:00:00Z', base_port: null },
    { resource: 'port:19000', owner_type: 'human', owner_id: 'human', note: 'manual', taken_at: '2026-12-20T12:00:00Z', base_port: null },
  ]);
  assert.deepEqual(slots.map((r) => ({ ...r })), [{ pool: 'test', pid: 4242, owner_type: 'run', owner_id: '4711', command: 'npm test', started_at: '2026-12-20T10:00:00Z' }]);
});

test('a v1 registry opens as v4 with its leases and an empty pool table', () => {
  const home = scratch();
  writeV2(home, false);
  const { rows, slots, version } = leaseRows(home);
  assert.equal(version, 4);
  assert.equal(rows.length, 3);
  assert.deepEqual(slots, []);
});

test('after the migration a process owner can lease, and a second open changes nothing', () => {
  const home = scratch();
  writeV2(home);
  const before = leaseRows(home);
  assert.deepEqual(leaseRows(home), before);
  const db = openRegistry(home);
  const deps = setup().deps;
  const got = take(db, inv, { type: 'process', id: '77:Mon Jan 1 00:00:00 2026' }, ['pixel-emu'], null, deps);
  assert.equal(got[0]!.owner_type, 'process');
});

// Source: dibs is upgraded while version 0.2.1 has leases in the file, which has schema 4 but neither the table of what a run's
// command took nor the one of the calls that may still give a lease back.
test('a registry that 0.2.1 wrote tells what the command of one run took from what another run took, until that lease is given back', () => {
  const { home, db: old, deps } = setup();
  const owner = { type: 'run', id: 'a' } as const;
  const first = take(old, inv, owner, ['iphone-real'], null, deps);
  old.exec('DROP TABLE taken_in_runs; DROP TABLE open_calls');
  old.close();
  const db = openRegistry(home);
  give(db, owner, [], false);
  take(db, inv, owner, ['iphone-real'], null, { ...deps, now: () => '2026-11-16T00:01:00Z', runs: ['outer', 'inner'] });
  assert.deepEqual(endRun(db, first, first, 'other', deps), []);
  assert.deepEqual(endRun(db, first, first, 'outer', deps).map((l) => l.taken_at), ['2026-11-16T00:01:00Z']);
  take(db, inv, owner, ['iphone-real'], null, { ...deps, now: () => '2026-11-16T00:02:00Z' });
  assert.deepEqual(endRun(db, first, first, 'outer', deps), []);
});

// Several dibs processes meeting a v2 file at once must migrate it once and all succeed.
test('concurrent opens of a v2 registry all succeed and keep the leases', async () => {
  const registry = new URL('../src/registry.ts', import.meta.url).href;
  const child = `const [t, home, mod] = process.argv.slice(1);
    const { openRegistry } = await import(mod);
    while (Date.now() < Number(t));
    openRegistry(home).close();`;
  for (let round = 0; round < 4; round++) {
    const home = scratch();
    writeV2(home);
    const start = Date.now() + 600;
    const codes = await Promise.all(
      Array.from({ length: 6 }, () =>
        new Promise<number>((res) => {
          const p = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', '--input-type=module', '-e', child, String(start), home, registry], { stdio: 'ignore' });
          p.on('exit', (c) => res(c ?? -1));
        }),
      ),
    );
    assert.deepEqual(codes, [0, 0, 0, 0, 0, 0], `round ${round}`);
    assert.equal(leaseRows(home).rows.length, 3);
  }
});
