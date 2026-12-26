import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { parseListening } from '../src/devices.ts';
import { envVars, ownerEnv } from '../src/env.ts';
import type { Device } from '../src/inventory.ts';
import { MachineError, adopt, answerCall, devices, endCall, endRun, give, list, openRegistry, startRun, take, tx, type BootPlan, type Deps, type Owner } from '../src/registry.ts';
import { alive, cli, cliHome, code, errorJson, inv, json, scratch, setup, stubTools } from './helpers.ts';

const run1: Owner = { type: 'run', id: '101' };
const run2: Owner = { type: 'run', id: '102' };
const human: Owner = { type: 'human', id: 'human' };

test('takes several resources atomically or none', () => {
  const { db, deps } = setup();
  take(db, inv, run1, ['pixel-emu'], null, deps);
  assert.equal(code(() => take(db, inv, run2, ['iphone-16', 'pixel-emu', 'port'], null, deps)), 'busy');
  assert.deepEqual(list(db, alive).map((l) => l.resource), ['pixel-emu']); // iPhone and port not taken
});

test('busy error names the holder and does not wait', () => {
  const { db, deps } = setup();
  take(db, inv, human, ['iphone-16'], 'manual test', deps);
  try {
    take(db, inv, run1, ['iphone-16'], null, deps);
    assert.fail('expected busy');
  } catch (e) {
    assert.equal((e as MachineError).code, 'busy');
    assert.match((e as Error).message, /human/);
  }
});

test('re-take by the same owner is idempotent', () => {
  const { db, deps } = setup();
  take(db, inv, run1, ['iphone-16'], null, deps);
  assert.equal(take(db, inv, run1, ['iphone-16'], null, deps).length, 1);
});

test('only inventory resources can be taken', () => {
  const { db, deps } = setup();
  assert.equal(code(() => take(db, inv, run1, ['my-personal-iPhone'], null, deps)), 'unknown-resource');
});

test('a booted simulator without a lease is not taken; a physical device is not checked', () => {
  const { db, deps } = setup({ booted: () => new Set(['B7E4D21A-3C58-4F09-9D6E-1A2F8C40B7D3', 'pixel_avd', '00008101-000A1B2C3D4E001E']) });
  assert.equal(code(() => take(db, inv, run1, ['iphone-16'], null, deps)), 'booted-without-lease');
  assert.equal(code(() => take(db, inv, run1, ['pixel-emu'], null, deps)), 'booted-without-lease');
  assert.equal(code(() => take(db, inv, run1, ['iphone-real'], null, deps)), 'ok');
});

test('own booted simulator can be re-taken', () => {
  let booted = new Set<string>();
  const { db, deps } = setup({ booted: () => booted });
  take(db, inv, run1, ['iphone-16'], null, deps);
  booted = new Set(['B7E4D21A-3C58-4F09-9D6E-1A2F8C40B7D3']);
  assert.equal(code(() => take(db, inv, run1, ['iphone-16'], null, deps)), 'ok');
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
  booted.add('pixel_avd_2'); // an agent outside dibs runs it
  assert.equal(code(() => take(db, inv, human, [any], null, deps)), 'busy');
  // Atomic as ever: a busy named resource leaves the alternative untaken.
  give(db, run1, [], false);
  booted.clear();
  take(db, inv, run2, ['iphone-16'], null, deps);
  assert.equal(code(() => take(db, inv, run1, ['iphone-16', any], null, deps)), 'busy');
  assert.deepEqual(list(db, alive).map((l) => l.resource), ['iphone-16']);
  // Two alternatives that share a device take two different ones.
  assert.deepEqual(take(db, inv, run1, [any, any], null, deps).map((l) => l.resource), ['pixel-emu', 'pixel-emu-2']);
  assert.equal(code(() => take(db, inv, run1, ['pixel-emu|my-phone'], null, deps)), 'unknown-resource');
});

// Source: audit finding leases-11: with one iOS 27 and one iOS 26 iPhone free, `ios:iphone ios:iphone@27` was busy, the other order was not.
const phones = {
  ...inv,
  devices: [['new-27', '27.0'], ['old-26', '26.2'], ['third-26', '26.2']].map(([id, runtime]): Device => ({ id: id!, platform: 'ios', type: 'sim', udid: `UDID-${id}`, class: 'ios:iphone', runtime: runtime! })),
};
const two = { ...phones, devices: phones.devices.slice(0, 2) };

test('overlapping group selectors get a device each in any order, and the same ones again', () => {
  for (const wanted of [['ios:iphone', 'ios:iphone@27'], ['ios:iphone@27', 'ios:iphone'], ['new-27|old-26', 'ios:iphone@27']]) {
    const { db, deps } = setup();
    for (const time of ['first', 'second']) {
      const got = take(db, two, run1, wanted, null, deps).map((l) => l.resource);
      assert.deepEqual(got, wanted[0]!.endsWith('@27') ? ['new-27', 'old-26'] : ['old-26', 'new-27'], `${wanted.join(' ')}, ${time} take`);
    }
    give(db, run1, [], false);
    take(db, two, run2, ['old-26'], null, deps);
    assert.throws(() => take(db, two, run1, wanted, null, deps), { code: 'busy', message: new RegExp(`none of ${wanted[1]!.replace('|', ', ')} is free`) });
    assert.equal(list(db, alive).length, 1, 'a take that fails leases nothing');
  }
});

test('a chain of group selectors moves more than one of them to another device', () => {
  const { db, deps } = setup();
  const wanted = ['new-27|old-26', 'old-26|third-26|new-27', 'ios:iphone@27', 'pixel-emu'];
  const more = { ...phones, devices: [...phones.devices, ...inv.devices] };
  assert.deepEqual(take(db, more, run1, wanted, null, deps).map((l) => l.resource), ['old-26', 'third-26', 'new-27', 'pixel-emu']);
});

// Source: README, a class takes "your own lease" first, and a retried take gets what the first one got.
test('a take repeated after more devices became free keeps the devices it holds and adds none', () => {
  const { db, deps } = setup();
  const wanted = ['new-27|old-26', 'new-27|third-26'];
  take(db, phones, run2, ['third-26'], null, deps);
  assert.deepEqual(take(db, phones, run1, wanted, null, deps).map((l) => l.resource), ['old-26', 'new-27']);
  give(db, run2, [], false);
  assert.deepEqual(take(db, phones, run1, wanted, null, deps).map((l) => l.resource), ['old-26', 'new-27']);
  assert.equal(list(db, alive).length, 2);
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

// Source: "allow derived ports such as port+4000": Maestro runs on the Metro port plus 4000.
const wide = { ...inv, ports: { from: 19000, to: 19003 } };
test('port+4000 leases the base and the port 4000 above it together', () => {
  const { db, deps } = setup();
  const got = take(db, wide, run1, ['port', 'port+4000'], null, deps);
  assert.deepEqual(got.map((l) => [l.resource, l.base_port]), [['port:19000', null], ['port:23000', 19000]]);
  assert.deepEqual(take(db, wide, run1, ['port', 'port+4000'], null, deps).map((l) => l.resource), ['port:19000', 'port:23000'], 'idempotent');
});

// Source: audit finding leases-10 (a): one port was the answer for two purposes, and env named no DIBS_PORT_PLUS_1.
test('port port port+1 answers three different ports, and the same three again, also when the first base is already held', () => {
  for (const before of [[], ['port']]) {
    const { db, deps } = setup();
    if (before.length) take(db, inv, run1, before, null, deps);
    for (const time of ['first', 'second']) {
      const got = take(db, inv, run1, ['port', 'port', 'port+1'], null, deps).map((l) => [l.resource, l.base_port]);
      assert.deepEqual(got, [['port:19000', null], ['port:19002', null], ['port:19001', 19000]], time);
    }
    assert.equal(list(db, alive).length, 3);
  }
});

// Source: audit finding leases-10 (a), for an owner that already holds the port under another purpose.
test('a derived port that its owner already holds for something else is refused by name, and nothing is added', () => {
  const { db, deps } = setup();
  take(db, wide, run1, ['port', 'port'], null, deps); // 19000 and 19001
  for (const wanted of [['port', 'port+1'], ['port', 'port', 'port+1']]) {
    assert.throws(() => take(db, wide, run1, wanted, null, deps), { code: 'no-free-port', message: /port:19001/ });
  }
  assert.equal(list(db, alive).length, 2);
});

// Source: audit finding leases-10 (b): an owner of port 65000 got port 69000.
test('an own base port too near 65535 for the derived port is refused, and nothing is added', () => {
  const { db, deps } = setup();
  const top = { ...inv, ports: { from: 65000, to: 65535 } };
  take(db, top, run1, ['port'], null, deps);
  assert.throws(() => take(db, top, run1, ['port', 'port+4000'], null, deps), { code: 'no-free-port', message: /69000/ });
  assert.equal(list(db, alive).length, 1);
  assert.deepEqual(take(db, top, run1, ['port', 'port+535'], null, deps).map((l) => l.resource), ['port:65000', 'port:65535']);
});

// Source: audit finding leases-10 (c): the derived port stayed leased, and the next take of the pair added a second one.
test('a base port given back takes its derived ports along, but not one of another owner', () => {
  const { db, deps } = setup();
  const pair = ['port:19000', 'port:23000'];
  for (const force of [false, true]) {
    assert.deepEqual(take(db, wide, run1, ['port', 'port+4000'], null, deps).map((l) => l.resource), pair);
    assert.deepEqual(give(db, force ? null : run1, ['port:19000'], force).map((l) => l.resource), pair);
    assert.deepEqual(list(db, alive), []);
  }
  take(db, wide, run1, ['port', 'port+4000'], null, deps);
  assert.deepEqual(give(db, run1, ['port:23000', 'port:19000'], false).map((l) => l.resource).sort(), pair, 'each once when both are named');
  take(db, wide, run1, ['port', 'port+4000'], null, deps);
  assert.deepEqual(give(db, run1, ['port:23000'], false).map((l) => l.resource), ['port:23000'], 'the base alone stays');
  give(db, run1, [], false);

  // A registry written before this rule can hold a derived port whose base another owner has now.
  db.prepare("INSERT INTO leases (resource, owner_type, owner_id, note, taken_at, base_port) VALUES ('port:23000', 'run', '102', NULL, 'x', 19000)").run();
  db.prepare("INSERT INTO leases (resource, owner_type, owner_id, note, taken_at) VALUES ('port:19000', 'run', '101', NULL, 'x')").run();
  assert.deepEqual(give(db, run1, ['port:19000'], false).map((l) => l.resource), ['port:19000']);
  assert.deepEqual(list(db, alive).map((l) => l.resource), ['port:23000']);
});

const portVars = (db: DatabaseSync) => envVars(ownerEnv(db, wide, run1)).filter(([k]) => k.startsWith('DIBS_PORT'));

// Source: the defect found beside leases-10: a lower port that the owner took later became the base of a second pair, and DIBS_PORT.
test('a pair stays the pair of its owner, in take and in env, after the owner took a lower port', () => {
  const { db, deps } = setup();
  const ports = (...wanted: string[]) => take(db, wide, run1, wanted, null, deps).map((l) => l.resource);
  take(db, wide, run2, ['port'], null, deps); // 19000
  assert.deepEqual(ports('port', 'port+4000'), ['port:19001', 'port:23001']);
  give(db, run2, [], false);
  assert.deepEqual(ports('port', 'port'), ['port:19001', 'port:19000']);
  assert.deepEqual(ports('port', 'port+4000'), ['port:19001', 'port:23001']);
  assert.deepEqual(portVars(db), [['DIBS_PORT', '19001'], ['DIBS_PORT_PLUS_4000', '23001'], ['DIBS_PORTS', '19000 19001 23001']]);

  assert.deepEqual(ports('port', 'port+2'), ['port:19001', 'port:19003'], 'another offset counts from the same port');
  assert.deepEqual(portVars(db).slice(0, 3), [['DIBS_PORT', '19001'], ['DIBS_PORT_PLUS_2', '19003'], ['DIBS_PORT_PLUS_4000', '23001']]);
});

// Source: the same defect, in a registry that an earlier version left with ports above two bases.
test('of two bases with ports above them, take answers the one that has the port asked for, and env names the ports of one only', () => {
  const { db, deps } = setup();
  const insert = db.prepare("INSERT INTO leases (resource, owner_type, owner_id, note, taken_at, base_port) VALUES (?, 'run', '101', NULL, 'x', ?)");
  for (const [port, base] of [[19000, null], [24000, 19000], [19001, null], [23001, 19001]] as const) insert.run(`port:${port}`, base);
  assert.deepEqual(take(db, wide, run1, ['port', 'port+4000'], null, deps).map((l) => l.resource), ['port:19001', 'port:23001']);
  assert.deepEqual(take(db, wide, run1, ['port', 'port+5000'], null, deps).map((l) => l.resource), ['port:19000', 'port:24000']);
  assert.deepEqual(portVars(db), [['DIBS_PORT', '19000'], ['DIBS_PORT_PLUS_5000', '24000'], ['DIBS_PORTS', '19000 19001 23001 24000']]);
});

const bootWithPorts = (db: DatabaseSync, deps: Deps, call: string) => {
  const plan: BootPlan = { limits: inv.limits, boot: true, call, targets: [], rows: [], created: [] };
  return take(db, inv, run1, ['port', 'port', 'port+1'], null, deps, plan);
};

// Source: README, overlapping calls of one owner share a lease, and an owner that holds ports gets them again.
test('a second take --boot gets the same ports while the first still boots', () => {
  const { db, deps } = setup();
  for (const call of ['1:', '2:']) {
    assert.deepEqual(bootWithPorts(db, deps, call).map((l) => l.resource), ['port:19000', 'port:19002', 'port:19001'], `call ${call}`);
  }
});

// Source: README, a failed take --boot gives back what it leased.
test('a take --boot that fails gives back every port', () => {
  const { db, deps } = setup();
  const leases = bootWithPorts(db, deps, '1:');
  tx(db, () => endCall(db, leases, '1:', deps));
  assert.deepEqual(list(db, alive), []);
});

// The calls of one owner in several shells, as the CLI makes them. `call` is the id of the dibs process, `inside` the runs whose command makes the call.
function shells() {
  let booted = new Set<string>();
  const { db, deps } = setup({ booted: () => booted });
  const sim = 'iphone-16';
  const noted = (call: string, wanted: string[], boot: boolean, inside: string[]) =>
    take(db, inv, run1, wanted, null, { ...deps, runs: inside }, { limits: { ...inv.limits, memory_budget_gb: 18 }, boot, call, targets: [], rows: [], created: [] });
  return {
    db, deps, sim,
    on: () => (booted = new Set(['B7E4D21A-3C58-4F09-9D6E-1A2F8C40B7D3'])),
    held: () => list(db, alive).map((l) => l.resource),
    noted,
    take: (inside: string[] = []) => take(db, inv, run1, [sim], null, { ...deps, runs: inside }),
    takeBoot: (inside: string[] = []) => answerCall(db, noted('9:', [sim], true, inside), '9:', { ...deps, runs: inside }),
    adopt: (inside: string[] = []) => adopt(db, inv, run1, sim, { ...deps, runs: inside }),
    // Starts the command of a run and returns what ends it: the answer names what that gave back.
    run: (call: string, wanted = [sim], inside: string[] = []) => {
      const leases = noted(call, wanted, false, inside);
      const own = startRun(db, leases, call);
      return () => endRun(db, leases, own, call, deps).map((l) => l.resource);
    },
  };
}

// Source: "the normal end of a dibs run does not take back a lease that another call of the same owner was answered with".
for (const how of ['take', 'takeBoot', 'adopt'] as const) {
  test(`the end of a dibs run leaves the device another shell of its owner got by ${how}, and gives back the port that shell did not ask for`, () => {
    const s = shells();
    const end = s.run('1:', [s.sim, 'port']);
    s.on();
    s[how]();
    assert.deepEqual(end(), ['port:19000']);
    assert.deepEqual(s.held(), [s.sim]);
  });
}

test('a dibs run leaves the device another shell got while the run itself still booted', () => {
  const s = shells();
  const leases = s.noted('1:', [s.sim, 'port'], true, []);
  s.takeBoot();
  const own = startRun(s.db, leases, '1:');
  assert.deepEqual(endRun(s.db, leases, own, '1:', s.deps).map((l) => l.resource), ['port:19000']);
  assert.deepEqual(s.held(), [s.sim]);
});

test('a lease that two dibs runs share goes with the last of them, whichever that is', () => {
  for (const firstEndsFirst of [true, false]) {
    const s = shells();
    const [one, two] = [s.run('1:'), s.run('2:')];
    assert.deepEqual((firstEndsFirst ? one : two)(), []);
    assert.deepEqual(s.held(), [s.sim]);
    assert.deepEqual((firstEndsFirst ? two : one)(), [s.sim]);
  }
});

// Source: README, a device that another dibs run uses is left to that call; once it stayed leased after both runs had ended. The end of a run
// alone tells whether its --take named the device: one that only the command leased stays.
for (const again of ['before', 'while', 'after']) {
  test(`a device the command of a dibs run took again ${again} a second run got it goes with the last of the two, or stays if --take of the first did not name it`, () => {
    for (const named of [true, false]) for (const firstEndsFirst of [true, false]) for (const secondTakes of [true, false]) {
      const s = shells();
      const one = s.run('1:', named ? [s.sim] : ['port']);
      if (named) give(s.db, run1, [], false);
      if (again === 'before') s.take(['1:']);
      const boots = again === 'while' ? s.noted('9:', [s.sim], true, ['1:']) : [];
      const two = s.run('2:');
      answerCall(s.db, boots, '9:', { ...s.deps, runs: ['1:'] });
      if (again === 'after') s.take(['1:']);
      if (secondTakes) s.take(['2:']);
      const how = JSON.stringify({ named, firstEndsFirst, secondTakes });
      assert.ok(!(firstEndsFirst ? one : two)().includes(s.sim), how);
      assert.ok(s.held().includes(s.sim), how);
      assert.equal((firstEndsFirst ? two : one)().includes(s.sim), named, how);
      assert.equal(s.held().includes(s.sim), !named, how);
    }
  });
}

// Source: audit finding leases-10 (c), by the end of a run: only its base port went, and the derived one stayed without it.
test('a port of a dibs run takes along the port its command derived from it', () => {
  const s = shells();
  const end = s.run('1:', ['port']);
  take(s.db, inv, run1, ['port', 'port+4000'], null, { ...s.deps, runs: ['1:'] });
  assert.deepEqual(end(), ['port:19000', 'port:23000']);
  assert.deepEqual(s.held(), []);
});

test('a device two dibs runs share goes with the run whose command gave it back and took it again', () => {
  for (const inside of [[], ['9:']]) {
    const s = shells();
    const one = s.run('1:', [s.sim], inside);
    s.take([...inside, '1:']);
    const two = s.run('2:', [s.sim], inside);
    give(s.db, run1, [], false);
    s.take([...inside, '2:']);
    assert.deepEqual(one(), []);
    assert.deepEqual(two(), [s.sim]);
  }
});

test('two dibs runs in the command of a third share a device that one of them took again for as long as they run', () => {
  const s = shells();
  const one = s.run('1:', [s.sim], ['9:']);
  give(s.db, run1, [], false);
  const two = s.run('2:', [s.sim], ['9:']);
  s.take(['9:', '1:']);
  assert.deepEqual(one(), []);
  assert.deepEqual(two(), [s.sim]);
});

// Source: README, dibs run gives back what --take leased: not a device its owner held before.
test('the end of a dibs run leaves a device its owner held before, also one the command gave back and took again', () => {
  for (const again of [false, true]) {
    const s = shells();
    s.take();
    const end = s.run('1:');
    if (again) give(s.db, run1, [], false);
    s.take(['1:']);
    assert.deepEqual(end(), []);
    assert.deepEqual(s.held(), [s.sim]);
  }
});

// Source: README, when the command ends dibs run gives back what --take leased. A test script that calls dibs itself must not change that.
test('what the command of a dibs run gets for itself goes with the run', () => {
  const ways: Record<string, (s: ReturnType<typeof shells>) => unknown> = {
    take: (s) => s.take(['1:']),
    'take --boot': (s) => s.takeBoot(['1:']),
    adopt: (s) => s.adopt(['1:']),
    'a nested run and a take in it': (s) => {
      const end = s.run('2:', [s.sim], ['1:']);
      s.take(['1:', '2:']);
      assert.deepEqual(end(), []);
    },
    'a take --boot that got its answer after a nested run, whose command had taken the device again, ended': (s) => {
      const end = s.run('2:', [s.sim], ['1:']);
      give(s.db, run1, [], false);
      s.take(['1:', '2:']);
      const leases = s.noted('9:', [s.sim], true, ['1:']);
      assert.deepEqual(end(), []);
      answerCall(s.db, leases, '9:', { ...s.deps, runs: ['1:'] });
    },
  };
  for (const [how, call] of Object.entries(ways)) {
    const s = shells();
    const end = s.run('1:');
    call(s);
    assert.deepEqual(end(), [s.sim], how);
  }
});

test('the end of a dibs run leaves a device its command gave back and took again, once another shell of its owner got it', () => {
  const s = shells();
  const end = s.run('1:');
  give(s.db, run1, [], false);
  s.take(['1:']);
  s.take();
  assert.deepEqual(end(), []);
  assert.deepEqual(s.held(), [s.sim]);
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
  take(db, inv, run1, ['iphone-16', 'port'], null, deps);
  assert.equal(code(() => give(db, run2, ['iphone-16'], false)), 'not-owner');
  assert.equal(code(() => give(db, human, ['iphone-16'], false)), 'not-owner');
  assert.equal(give(db, run1, [], false).length, 2);
  take(db, inv, run2, ['pixel-emu'], null, deps);
  assert.equal(give(db, null, ['pixel-emu'], true).length, 1);
  assert.equal(list(db, alive).length, 0);
});

test('checkout lease is pruned when its path is gone', () => {
  let exists = true;
  const { db, deps } = setup({ pathExists: () => exists });
  take(db, inv, { type: 'checkout', id: '/wt/feature' }, ['iphone-16'], null, deps);
  exists = false;
  assert.equal(code(() => take(db, inv, run1, ['iphone-16'], null, { ...deps, pathExists: () => exists })), 'ok');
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
  assert.deepEqual(ds.map((d) => [d.id, d.lease?.owner_id ?? null]), [['iphone-16', null], ['pixel-emu', '101'], ['pixel-emu-2', null], ['iphone-real', null]]);
  assert.equal(ds[1]!.avd, 'pixel_avd'); // the platform id comes along, so a caller can boot it
});

test('concurrent processes: exactly one wins the same device', async () => {
  const home = scratch();
  // physical device: no simctl call, so the race is only on the registry
  writeFileSync(join(home, 'inventory.yaml'), 'ports: {from: 19000, to: 19999}\ndisk: {dispatch_min_gb: 40, run_min_gb: 15}\ndevices:\n  - {id: phone, platform: ios, type: physical, udid: 00008030-000000000000000B}\n');
  const cli = fileURLToPath(new URL('../src/cli.ts', import.meta.url));
  const one = (i: number) =>
    new Promise<number>((res) => {
      const p = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', cli, 'take', 'phone', 'port', '--run', String(i)], {
        env: { ...process.env, ...stubTools({}).env, DIBS_HOME: home, MACHINE_HOME: home },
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
  const newHome = scratch();
  const oldHome = scratch();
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
    const home = scratch();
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
