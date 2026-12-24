import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { parseListening } from '../src/devices.ts';
import { MachineError, devices, endCall, give, list, openRegistry, take, tx, type BootPlan, type Deps, type Owner } from '../src/registry.ts';
import { alive, cli, cliHome, code, errorJson, inv, json, scratch, setup } from './helpers.ts';

const run1: Owner = { type: 'run', id: '101' };
const run2: Owner = { type: 'run', id: '102' };
const human: Owner = { type: 'human', id: 'human' };

test('takes several resources atomically or none', () => {
  const { db, deps } = setup();
  take(db, inv, run1, ['pixel-emu'], null, deps);
  assert.equal(code(() => take(db, inv, run2, ['factory-iPhone-16', 'pixel-emu', 'port'], null, deps)), 'busy');
  assert.deepEqual(list(db, alive).map((l) => l.resource), ['pixel-emu']); // iPhone and port not taken
});

test('busy error names the holder and does not wait', () => {
  const { db, deps } = setup();
  take(db, inv, human, ['factory-iPhone-16'], 'manual test', deps);
  try {
    take(db, inv, run1, ['factory-iPhone-16'], null, deps);
    assert.fail('expected busy');
  } catch (e) {
    assert.equal((e as MachineError).code, 'busy');
    assert.match((e as Error).message, /human/);
  }
});

test('re-take by the same owner is idempotent', () => {
  const { db, deps } = setup();
  take(db, inv, run1, ['factory-iPhone-16'], null, deps);
  assert.equal(take(db, inv, run1, ['factory-iPhone-16'], null, deps).length, 1);
});

test('only inventory resources can be taken', () => {
  const { db, deps } = setup();
  assert.equal(code(() => take(db, inv, run1, ['my-personal-iPhone'], null, deps)), 'unknown-resource');
});

test('a booted simulator without a lease is not taken; a physical device is not checked', () => {
  const { db, deps } = setup({ booted: () => new Set(['UDID-1', 'factory_pixel', 'UDID-REAL']) });
  assert.equal(code(() => take(db, inv, run1, ['factory-iPhone-16'], null, deps)), 'booted-without-lease');
  assert.equal(code(() => take(db, inv, run1, ['pixel-emu'], null, deps)), 'booted-without-lease');
  assert.equal(code(() => take(db, inv, run1, ['iphone-real'], null, deps)), 'ok');
});

test('own booted simulator can be re-taken', () => {
  let booted = new Set<string>();
  const { db, deps } = setup({ booted: () => booted });
  take(db, inv, run1, ['factory-iPhone-16'], null, deps);
  booted = new Set(['UDID-1']);
  assert.equal(code(() => take(db, inv, run1, ['factory-iPhone-16'], null, deps)), 'ok');
});

test('a|b takes the first free of them: leased or booted without a lease is skipped, own lease kept; none free → busy', () => {
  const booted = new Set<string>();
  const { db, deps } = setup({ booted: () => booted });
  const any = 'pixel-emu|pixel-emu-2';
  assert.deepEqual(take(db, inv, run1, [any, 'port'], null, deps).map((l) => l.resource), ['pixel-emu', 'port:19000']);
  assert.deepEqual(take(db, inv, run1, [any], null, deps).map((l) => l.resource), ['pixel-emu'], 'its own lease again, not a second device');
  assert.deepEqual(take(db, inv, run2, [any], null, deps).map((l) => l.resource), ['pixel-emu-2']);
  assert.equal(code(() => take(db, inv, human, [any], null, deps)), 'busy');
  give(db, run2, [], false);
  booted.add('factory_pixel_2'); // an agent outside dibs runs it
  assert.equal(code(() => take(db, inv, human, [any], null, deps)), 'busy');
  // Atomic as ever: a busy named resource leaves the alternative untaken.
  give(db, run1, [], false);
  booted.clear();
  take(db, inv, run2, ['factory-iPhone-16'], null, deps);
  assert.equal(code(() => take(db, inv, run1, ['factory-iPhone-16', any], null, deps)), 'busy');
  assert.deepEqual(list(db, alive).map((l) => l.resource), ['factory-iPhone-16']);
  // Two alternatives that share a device take two different ones.
  assert.deepEqual(take(db, inv, run1, [any, any], null, deps).map((l) => l.resource), ['pixel-emu', 'pixel-emu-2']);
  assert.equal(code(() => take(db, inv, run1, ['pixel-emu|my-phone'], null, deps)), 'unknown-resource');
});

test('ports: first free in range, then no-free-port', () => {
  const { db, deps } = setup();
  assert.deepEqual(take(db, inv, run1, ['port', 'port'], null, deps).map((l) => l.resource), ['port:19000', 'port:19001']);
  give(db, run1, ['port:19000'], false);
  assert.deepEqual(take(db, inv, run2, ['port'], null, deps).map((l) => l.resource), ['port:19000']);
  take(db, inv, human, ['port'], null, deps); // 19002
  assert.equal(code(() => take(db, inv, run2, ['port', 'port'], null, deps)), 'no-free-port');
});

// Source: "make take port idempotent per owner".
test('take port again by the same owner returns the same port instead of a second one', () => {
  const { db, deps } = setup();
  const first = take(db, inv, run1, ['port'], null, deps).map((l) => l.resource);
  assert.deepEqual(first, ['port:19000']);
  assert.deepEqual(take(db, inv, run1, ['port'], null, deps).map((l) => l.resource), first);
  assert.deepEqual(take(db, inv, run1, ['port', 'port'], null, deps).map((l) => l.resource), ['port:19000', 'port:19001'], 'a second port is added only when two are asked');
  assert.equal(list(db, alive).length, 2);
});

// Source: "allow derived ports such as port+4000 (photo-printer-app runs Maestro on Metro port plus 4000)".
const wide = { ...inv, ports: { from: 19000, to: 19003 } };
test('port+4000 leases the base and the port 4000 above it together', () => {
  const { db, deps } = setup();
  const got = take(db, wide, run1, ['port', 'port+4000'], null, deps);
  assert.deepEqual(got.map((l) => [l.resource, l.base_port]), [['port:19000', null], ['port:23000', 19000]]);
  assert.deepEqual(take(db, wide, run1, ['port', 'port+4000'], null, deps).map((l) => l.resource), ['port:19000', 'port:23000'], 'idempotent');
});

// `port port port+1` answers with 19001 twice: it is the second port and the derived one.
const bootWithPorts = (db: DatabaseSync, deps: Deps, call: string) => {
  const plan: BootPlan = { limits: inv.limits, boot: true, call, targets: [], rows: [], created: [] };
  return take(db, inv, run1, ['port', 'port', 'port+1'], null, deps, plan);
};

// Source: README, overlapping calls of one owner share a lease, and an owner that holds ports gets them again.
test('a second take --boot gets the same ports while the first still boots, also with one port in the answer twice', () => {
  const { db, deps } = setup();
  for (const call of ['1:', '2:']) {
    assert.deepEqual(bootWithPorts(db, deps, call).map((l) => l.resource), ['port:19000', 'port:19001', 'port:19001'], `call ${call}`);
  }
});

// Source: README, a failed take --boot gives back what it leased.
test('a take --boot that fails gives back every port, also with one port in the answer twice', () => {
  const { db, deps } = setup();
  const leases = bootWithPorts(db, deps, '1:');
  tx(db, () => endCall(db, leases, '1:', deps));
  assert.deepEqual(list(db, alive), []);
});

test('port+4000 skips a base whose derived port is leased or listening, and needs a port beside it', () => {
  const { db, deps } = setup({ listening: () => new Set([23001]) });
  take(db, wide, run2, ['port'], null, deps); // 19000
  db.prepare("INSERT INTO leases (resource, owner_type, owner_id, note, taken_at) VALUES ('port:23002', 'human', 'human', NULL, 'x')").run();
  // 19001: derived 23001 listens; 19002: derived 23002 leased; 19003 is the first base with a free derived port
  assert.deepEqual(take(db, wide, run1, ['port', 'port+4000'], null, deps).map((l) => l.resource), ['port:19003', 'port:23003']);
  assert.equal(code(() => take(db, wide, run1, ['port+4000'], null, deps)), 'unknown-resource');
  assert.equal(code(() => take(db, wide, run1, ['port', 'port+0'], null, deps)), 'unknown-resource');
});

test('an own base port whose derived port someone else holds is busy, and nothing is added', () => {
  const { db, deps } = setup();
  take(db, wide, run1, ['port'], null, deps);
  take(db, wide, run2, ['port'], null, deps); // 19001
  db.prepare("INSERT INTO leases (resource, owner_type, owner_id, note, taken_at) VALUES ('port:23000', 'human', 'human', NULL, 'x')").run();
  assert.equal(code(() => take(db, wide, run1, ['port', 'port+4000'], null, deps)), 'busy');
  assert.equal(list(db, alive).filter((l) => l.owner_id === '101').length, 1);
});

test('ports: a port some process listens on without a lease (a Metro of an agent outside dibs) is skipped', () => {
  let asked = 0;
  const { db, deps } = setup({ listening: () => (asked++, new Set([19000, 19001])) });
  take(db, inv, run1, ['pixel-emu'], null, deps);
  assert.equal(asked, 0, 'no port wanted, no netstat');
  assert.deepEqual(take(db, inv, run1, ['port'], null, deps).map((l) => l.resource), ['port:19002']);
  assert.equal(code(() => take(db, inv, run2, ['port'], null, deps)), 'no-free-port');
});

test('listeningPorts: the ports of the n lines of `lsof -Fn`, IPv4 and IPv6', () => {
  const out = ['p28262', 'f39', 'n*:19001', 'p1078', 'f9', 'n127.0.0.1:10000', 'f10', 'n[::1]:62820', ''].join('\n');
  assert.deepEqual([...parseListening(out)].sort(), [10000, 19001, 62820]);
  assert.deepEqual([...parseListening('')], []);
});

// Source: "make give of an unknown id an error".
test('give of an id that holds no lease is an error and releases nothing, also with force', () => {
  const { db, deps } = setup();
  take(db, inv, run1, ['pixel-emu'], null, deps);
  for (const force of [false, true]) {
    try {
      give(db, run1, ['pixel-emu', 'typo'], force);
      assert.fail('expected unknown-lease');
    } catch (e) {
      assert.equal((e as MachineError).code, 'unknown-lease');
      assert.deepEqual((e as MachineError).detail, { resources: ['typo'] });
    }
  }
  assert.equal(list(db, alive).length, 1);
});

test('give: own only, all of owner, force for the human', () => {
  const { db, deps } = setup();
  take(db, inv, run1, ['factory-iPhone-16', 'port'], null, deps);
  assert.equal(code(() => give(db, run2, ['factory-iPhone-16'], false)), 'not-owner');
  assert.equal(code(() => give(db, human, ['factory-iPhone-16'], false)), 'not-owner');
  assert.equal(give(db, run1, [], false).length, 2);
  take(db, inv, run2, ['pixel-emu'], null, deps);
  assert.equal(give(db, null, ['pixel-emu'], true).length, 1);
  assert.equal(list(db, alive).length, 0);
});

test('checkout lease is pruned when its path is gone', () => {
  let exists = true;
  const { db, deps } = setup({ pathExists: () => exists });
  take(db, inv, { type: 'checkout', id: '/wt/feature' }, ['factory-iPhone-16'], null, deps);
  exists = false;
  assert.equal(code(() => take(db, inv, run1, ['factory-iPhone-16'], null, { ...deps, pathExists: () => exists })), 'ok');
});

test('newer schema is refused', () => {
  const { home, db } = setup();
  db.exec('PRAGMA user_version = 99');
  db.close();
  assert.throws(() => openRegistry(home), /newer/);
});

test('devices lists every inventory device with its lease, null when free', () => {
  const { db, deps } = setup();
  take(db, inv, run1, ['pixel-emu', 'port'], null, deps);
  const ds = devices(db, inv, alive);
  assert.deepEqual(ds.map((d) => [d.id, d.lease?.owner_id ?? null]), [['factory-iPhone-16', null], ['pixel-emu', '101'], ['pixel-emu-2', null], ['iphone-real', null]]);
  assert.equal(ds[1]!.avd, 'factory_pixel'); // the platform id comes along, so a caller can boot it
});

test('concurrent processes: exactly one wins the same device', async () => {
  const home = mkdtempSync(join(tmpdir(), 'dibs '));
  // physical device: no simctl call, so the race is only on the registry
  writeFileSync(join(home, 'inventory.yaml'), 'ports: {from: 19000, to: 19999}\ndisk: {dispatch_min_gb: 40, run_min_gb: 15}\ndevices:\n  - {id: phone, platform: ios, type: physical, udid: X}\n');
  const cli = fileURLToPath(new URL('../src/cli.ts', import.meta.url));
  const one = (i: number) =>
    new Promise<number>((res) => {
      const p = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', cli, 'take', 'phone', 'port', '--run', String(i)], {
        env: { ...process.env, DIBS_HOME: home, MACHINE_HOME: home },
        stdio: 'ignore',
      });
      p.on('exit', (c) => res(c ?? -1));
    });
  const codes = await Promise.all(Array.from({ length: 8 }, (_, i) => one(i)));
  assert.equal(codes.filter((c) => c === 0).length, 1, `exit codes: ${codes}`);
  assert.ok(codes.every((c) => c === 0 || c === 2), `exit codes: ${codes}`);
  const db = openRegistry(home);
  assert.equal(list(db, alive).length, 2); // phone + one port, nothing from losers
});

// The tool was renamed from machine to dibs: setups that only set MACHINE_HOME must keep working, and DIBS_HOME must win.
test('DIBS_HOME wins over MACHINE_HOME; MACHINE_HOME alone still works', async () => {
  const cli = fileURLToPath(new URL('../src/cli.ts', import.meta.url));
  const newHome = mkdtempSync(join(tmpdir(), 'dibs '));
  const oldHome = mkdtempSync(join(tmpdir(), 'dibs '));
  const exit = (env: Record<string, string>) =>
    new Promise<number>((res) => {
      const base = { ...process.env };
      delete base.DIBS_HOME;
      const p = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', cli, 'list'], { env: { ...base, ...env }, stdio: 'ignore' });
      p.on('exit', (c) => res(c ?? -1));
    });
  assert.equal(await exit({ DIBS_HOME: newHome, MACHINE_HOME: oldHome }), 0);
  assert.ok(existsSync(join(newHome, 'leases.db')));
  assert.ok(!existsSync(join(oldHome, 'leases.db')));
  assert.equal(await exit({ MACHINE_HOME: oldHome }), 0);
  assert.ok(existsSync(join(oldHome, 'leases.db')));
});

// Several processes opening a brand-new registry at once must all succeed, not fail with "database is locked".
// The children spin until a shared start time, so their opens really overlap.
test('concurrent first opens of a new registry all succeed', async () => {
  const registry = new URL('../src/registry.ts', import.meta.url).href;
  const child = `const [t, home, mod] = process.argv.slice(1);
    const { openRegistry } = await import(mod);
    while (Date.now() < Number(t));
    openRegistry(home).close();`;
  for (let round = 0; round < 8; round++) {
    const home = mkdtempSync(join(tmpdir(), 'dibs '));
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
  }
});
