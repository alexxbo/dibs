import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { doctor } from '../src/doctor.ts';
import { list, sweep, take, type Owner } from '../src/registry.ts';
import { processStart, processStarts } from '../src/owner.ts';
import { cli, cliHome, cliPath, expectExit, inv, json, scratch, setup, stubTools } from './helpers.ts';

const START = 'Tue Dec 22 10:00:00 2026';
const proc = (pid: number, start = START): Owner => ({ type: 'process', id: `${pid}:${start}` });
const insert = (db: DatabaseSync, resource: string, o: Owner, takenAt = '2026-12-22T10:00:00Z') =>
  db.prepare('INSERT INTO leases (resource, owner_type, owner_id, note, taken_at) VALUES (?, ?, ?, NULL, ?)').run(resource, o.type, o.id, takenAt);

// Source: "A process owner's leases die with its process, checkout leases die with their path, run leases live until give --run".
test('sweep drops dead process and removed checkout leases and never run or human leases', () => {
  const { db } = setup();
  insert(db, 'pixel-emu', proc(10)); // alive
  insert(db, 'pixel-emu-2', proc(11)); // pid gone
  insert(db, 'iphone-16', proc(12)); // pid reused by a process that started later
  insert(db, 'port:19000', proc(13)); // pid with the same start time
  insert(db, 'port:19001', { type: 'checkout', id: '/gone/wt' });
  insert(db, 'port:19002', { type: 'run', id: '5' }, '2020-01-01T00:00:00Z');
  insert(db, 'iphone-real', { type: 'human', id: 'human' }, '2020-01-01T00:00:00Z');
  const starts: Record<number, string | null> = { 10: START, 11: null, 12: 'Tue Dec 22 11:30:00 2026', 13: START };
  const dead = sweep(db, { pathExists: (p) => p !== '/gone/wt', processStart: (pid) => starts[pid] ?? null });
  assert.deepEqual(dead.map((l) => l.resource).sort(), ['iphone-16', 'pixel-emu-2', 'port:19001']);
  assert.deepEqual((db.prepare('SELECT resource FROM leases ORDER BY resource').all() as { resource: string }[]).map((r) => r.resource), ['iphone-real', 'pixel-emu', 'port:19000', 'port:19002']);
});

// Source: review of this task, answered by the captain: a sandbox that blocks ps must not stop every take and list.
test('sweep keeps a process lease whose start time cannot be read and still drops a gone pid', () => {
  const { db } = setup();
  insert(db, 'pixel-emu', proc(10));
  insert(db, 'pixel-emu-2', proc(11));
  const unreadable = (pid: number) => {
    if (pid === 10) throw new Error('cannot read the start time of process 10: spawnSync ps EPERM');
    return null;
  };
  assert.deepEqual(sweep(db, { pathExists: () => true, processStart: unreadable }).map((l) => l.resource), ['pixel-emu-2']);
});

// Source: review of the lease dibs holds while it shuts a device down; written where ps is blocked, it was dropped by a take outside.
test('sweep keeps a process lease that was stored without a start time until its pid is gone', () => {
  const { db } = setup();
  insert(db, 'pixel-emu', { type: 'process', id: '10:' });
  insert(db, 'pixel-emu-2', { type: 'process', id: '11:' });
  const dead = sweep(db, { pathExists: () => true, processStart: (pid) => (pid === 10 ? START : null) });
  assert.deepEqual(dead.map((l) => l.resource), ['pixel-emu-2']);
});

// Source: "Every take, list and doctor sweeps dead owners inside the write transaction."
test('take, list and doctor each free the lease of a dead owner', () => {
  const dead = { processStart: () => null as string | null };
  for (const via of ['take', 'list', 'doctor'] as const) {
    const { db, deps } = setup(dead);
    insert(db, 'pixel-emu', proc(10));
    if (via === 'take') {
      assert.deepEqual(take(db, inv, { type: 'run', id: '1' }, ['pixel-emu'], null, deps).map((l) => l.owner_id), ['1'], 'taken at once, not busy');
    } else if (via === 'list') assert.deepEqual(list(db, deps), []);
    else assert.equal(doctor(db, inv, deps, false).swept.length, 1);
    if (via !== 'take') assert.equal((db.prepare('SELECT count(*) AS n FROM leases').get() as { n: number }).n, 0, via);
  }
});

// Source: ps was asked for each owner under the write lock, up to 5 s each, and other dibs calls exited 11 meanwhile. A lease must still not
// be judged dead by one call and handed out by another in between.
test('ps is asked about the owners before the write lock, and a lease that another call hands out meanwhile stays', () => {
  const { db, deps, home } = setup();
  insert(db, 'pixel-emu', proc(10));
  insert(db, 'iphone-16', proc(12));
  const asked: number[] = [];
  const left = list(db, {
    ...deps,
    processStart: (pid) => {
      asked.push(pid);
      if (pid !== 10) return START;
      const other = new DatabaseSync(join(home, 'leases.db'), { timeout: 0 }); // fails at once on a locked registry
      other.exec("DELETE FROM leases WHERE resource = 'pixel-emu'");
      insert(other, 'pixel-emu', proc(11));
      other.close();
      return null; // 10 is gone
    },
  });
  assert.deepEqual(left.map((l) => [l.resource, l.owner_id]), [['iphone-16', `12:${START}`], ['pixel-emu', `11:${START}`]]);
  assert.deepEqual(asked.sort(), [10, 12], 'each owner is asked for once');
});

// Source: the same finding; with one ps for each owner a call waited 5 s for every one of them on a loaded Mac.
test('one ps answers for all process owners', () => {
  const bin = scratch('dibs ps ');
  const log = join(bin, 'calls.log');
  writeFileSync(join(bin, 'ps'), `#!/bin/sh\necho x >> "${log}"\nexec /bin/ps "$@"\n`, { mode: 0o755 });
  const children = [1, 2, 3].map(() => spawn('/bin/sleep', ['60']));
  const path = process.env.PATH;
  process.env.PATH = `${bin}:${path}`;
  try {
    const { db, deps } = setup();
    const pids = children.map((c) => c.pid!);
    pids.forEach((pid, i) => insert(db, `port:1900${i}`, proc(pid, i === 0 ? START : processStart(pid)!))); // the first pid was used again
    writeFileSync(log, '');
    assert.deepEqual(list(db, { ...deps, processStart, processStarts }).map((l) => l.resource), ['port:19001', 'port:19002']);
    assert.equal(readFileSync(log, 'utf8'), 'x\n');
  } finally {
    process.env.PATH = path;
    for (const c of children) c.kill();
  }
});

// A live process that took a port as a process owner, with stand-in probes first on PATH (stubTools) and the real ps
// behind them. Rejects when it exits before it printed, instead of leaving the test waiting for ever.
async function holdLease(home: string) {
  const child = spawn(
    process.execPath,
    ['--input-type=module', '-e', `import { execFileSync } from 'node:child_process';
      const out = execFileSync(process.execPath, ['--disable-warning=ExperimentalWarning', ${JSON.stringify(cliPath)}, 'take', 'port'], { env: process.env, cwd: ${JSON.stringify(tmpdir())} });
      console.log(out.toString().replace(/\\s+/g, ' '));
      process.stdin.resume();`],
    { env: { ...process.env, ...stubTools({}).env, DIBS_HOME: home, MACHINE_HOME: home }, stdio: ['pipe', 'pipe', 'inherit'] },
  );
  const line = await new Promise<string>((res, rej) => {
    child.stdout.once('data', (d) => res(String(d)));
    child.once('exit', (c) => rej(new Error(`the lease holder exited with ${c} before it took a lease`)));
  });
  return { child, line };
}

// Source: "A process owner's leases die with its process" - a real process, a real ps.
test('CLI: a lease of a process that exits is gone on the next list', async () => {
  const home = cliHome();
  const { child, line } = await holdLease(home);
  try {
    assert.match(line, new RegExp(`"owner_type": "process", "owner_id": "${child.pid}:`));
    const during = json(await cli(home, ['list']));
    assert.match(during.leases[0].resource, /^port:\d+$/);
    assert.equal(during.leases.length, 1);
    child.stdin.end();
    await new Promise((res) => child.on('exit', res));
    assert.deepEqual(json(await cli(home, ['list'])).leases, []);
  } finally {
    // A holder left alive keeps the test file's process, and so the whole run, going for ever.
    child.kill('SIGKILL');
  }
});

// Source: "run leases live until give --run and doctor flags old ones, and doctor flags human leases older than 24 h".
test('doctor flags run and human leases of 24 h or more, leaves younger ones, and --fix frees old run leases only', () => {
  const now = '2026-12-22T12:00:00Z';
  const { db, deps } = setup({ now: () => now });
  insert(db, 'pixel-emu', { type: 'run', id: '7' }, '2026-12-21T11:00:00Z'); // 25 h
  insert(db, 'pixel-emu-2', { type: 'run', id: '8' }, '2026-12-21T13:00:00Z'); // 23 h
  insert(db, 'iphone-real', { type: 'human', id: 'human' }, '2026-12-21T11:00:00Z'); // 25 h
  insert(db, 'iphone-16', { type: 'human', id: 'human' }, '2026-12-21T13:00:00Z'); // 23 h
  const kinds = (r: ReturnType<typeof doctor>) => r.findings.map((f) => [f.kind, f.resource]);
  assert.deepEqual(kinds(doctor(db, inv, deps, false)), [['old-human-lease', 'iphone-real'], ['old-run-lease', 'pixel-emu']]);
  const fixed = doctor(db, inv, deps, true);
  assert.deepEqual(fixed.fixed.map((l) => l.resource), ['pixel-emu']);
  assert.deepEqual(kinds(fixed), [['old-human-lease', 'iphone-real']]);
  assert.deepEqual(list(db, deps).map((l) => l.resource), ['iphone-16', 'iphone-real', 'pixel-emu-2']);
});

// Source: audit finding leases-10 (c), by doctor: a derived port taken later than its base is younger than 24 h when the base goes. The call
// that took it was killed, which doctor flags while the lease stands.
test('doctor --fix that frees an old base port frees the port its run derived from it later', () => {
  let now = '2026-12-21T11:00:00Z';
  const { db, deps } = setup({ now: () => now });
  const run: Owner = { type: 'run', id: '7' };
  take(db, inv, run, ['port'], null, deps);
  now = '2026-12-22T11:00:00Z';
  take(db, inv, run, ['port', 'port+4000'], null, deps, { limits: inv.limits, boot: false, call: '5:an earlier start', targets: [], created: [], rows: [] });
  now = '2026-12-22T12:00:00Z';
  assert.deepEqual(doctor(db, inv, deps, false).findings.map((f) => [f.kind, f.resource]), [['old-run-lease', 'port:19000'], ['dead-run-lease', 'port:23000']]);
  const report = doctor(db, inv, deps, true);
  assert.deepEqual(report.fixed.map((l) => l.resource), ['port:19000', 'port:23000']);
  assert.deepEqual(report.findings, []);
  assert.deepEqual(list(db, deps), []);
});

test('CLI: doctor exits 10 while it has findings and 0 when clean', async () => {
  const home = cliHome();
  const { env } = stubTools({});
  expectExit(await cli(home, ['doctor'], { env }), 0);
  const db = new DatabaseSync(join(home, 'leases.db'));
  insert(db, 'phone', { type: 'run', id: '7' }, '2020-01-01T00:00:00Z');
  db.close();
  const r = await cli(home, ['doctor'], { env });
  expectExit(r, 10);
  assert.equal(json(r).findings[0].kind, 'old-run-lease');
  expectExit(await cli(home, ['doctor', '--fix'], { env }), 0);
});

// Source: review of this task: with ps blocked, a live process-owned lease of another caller must not fail take or list.
test('CLI: with no ps on PATH, list and a --run take still work while a live process holds a lease', async () => {
  const home = cliHome();
  const { child, line } = await holdLease(home);
  try {
    const { bin } = stubTools({});
    const noPs = { PATH: bin };
    const during = json(await cli(home, ['list'], { env: noPs }));
    assert.equal(during.leases.length, 1);
    expectExit(await cli(home, ['take', 'port', '--run', 'x'], { env: noPs }), 0);
  } finally {
    child.kill('SIGKILL');
  }
});
