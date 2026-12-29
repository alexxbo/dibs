// Intent: what ends a lease is right (the audit's findings on the sweep, on killed runs, on the names give takes and on the variables
// of given-back leases): a live checkout keeps its lease, a lease nobody may still want is shown and never dropped on a guess, give
// takes every name that take takes, and no variable tells of a device or port its owner does not hold.
import assert from 'node:assert/strict';
import { execFileSync, type ChildProcess } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { namesOf } from '../src/catalog.ts';
import { doctor } from '../src/doctor.ts';
import { mountPoint, pathExists } from '../src/owner.ts';
import { give, list, openRegistry, realDeps, take } from '../src/registry.ts';
import { cli, cliHome, cliPath, expectExit, INVENTORY_YAML, inv, json, scratch, setup, stubDiscovery, stubLifecycle, stubTools, until } from './helpers.ts';
import { holders, machine, withBudget } from './machine.ts';

const fixture = (name: string) => readFileSync(fileURLToPath(new URL(`./fixtures/${name}`, import.meta.url)), 'utf8');
const SE = '7DFC7024-088F-46B6-80D2-15216D206FA6';

const resources = async (home: string, env: Record<string, string>) => json(await cli(home, ['list'], { env })).leases.map((l: { resource: string }) => l.resource);

test('a checkout that the caller may not look at keeps its lease; a removed one does not', async () => {
  const home = cliHome();
  const { env } = stubTools({});
  const parent = scratch('dibs parent ');
  const checkout = join(parent, 'wt');
  mkdirSync(checkout);
  expectExit(await cli(home, ['take', 'phone', '--checkout', checkout], { env }), 0);
  chmodSync(parent, 0o000);
  try {
    assert.deepEqual(await resources(home, env), ['phone']);
  } finally {
    chmodSync(parent, 0o755);
  }
  rmSync(checkout, { recursive: true });
  assert.deepEqual(await resources(home, env), []);
});

test('a checkout on a volume that is not mounted is not removed; one deleted from a mounted volume is', () => {
  const volumes = scratch('dibs volumes ');
  assert.equal(pathExists(`${volumes}/Disk/wt`, volumes), true);
  assert.equal(pathExists(`${volumes}/Disk`, volumes), true); // the checkout is the volume itself
  mkdirSync(`${volumes}/Disk`);
  assert.equal(pathExists(`${volumes}/Disk/wt`, volumes), false);
  assert.equal(pathExists(`${volumes}-other/wt`, volumes), false); // not under the volumes folder
});

// /dev is a volume of its own on every Mac, and a folder that a detached volume leaves behind is a plain folder.
test('a checkout on a volume mounted outside /Volumes is removed only while that volume is mounted', () => {
  const left = realpathSync(scratch('dibs mount '));
  assert.equal(mountPoint('/dev/null'), '/dev');
  assert.notEqual(mountPoint(left), left);
  for (const [volume, kept] of [[left, true], ['/dev', false]] as const) {
    const { db, deps } = setup({ pathExists: realDeps(() => new Set(), () => new Set()).pathExists, mountPoint: () => volume });
    take(db, inv, { type: 'checkout', id: `${volume}/wt` }, ['iphone-real'], null, deps);
    assert.equal(list(db, deps).length === 1, kept, volume);
  }
});

test('doctor shows the lease of a dibs run that was killed, and --fix does not drop it', async () => {
  const home = cliHome();
  const { env } = stubTools({});
  const pidFile = join(scratch(), 'pid');
  let dibs: ChildProcess | undefined;
  const run = cli(home, ['run', '--take', 'phone', '--run', '1', '--', 'sh', '-c', `echo $$ > "${pidFile}"; exec sleep 60`], { env, spawned: (p) => (dibs = p) });
  await until('the command started', () => existsSync(pidFile) && readFileSync(pidFile, 'utf8').endsWith('\n'));
  try {
    expectExit(await cli(home, ['doctor'], { env }), 0); // a run that lives is nothing to report
    dibs!.kill('SIGKILL');
    await run;
    for (const args of [['doctor'], ['doctor', '--fix']]) {
      const r = await cli(home, args, { env });
      expectExit(r, 10);
      assert.deepEqual(json(r).findings.map((f: { kind: string; resource: string }) => [f.kind, f.resource]), [['dead-run-lease', 'phone']]);
      assert.deepEqual(json(r).fixed, []);
    }
    assert.deepEqual(await resources(home, env), ['phone']);
    // The owner asks for the lease again: somebody uses it, so it is no leftover any more.
    expectExit(await cli(home, ['take', 'phone', '--run', '1'], { env }), 0);
    expectExit(await cli(home, ['doctor'], { env }), 0);
  } finally {
    process.kill(-Number(readFileSync(pidFile, 'utf8')), 'SIGKILL'); // the command outlived its dibs, in a group of its own
  }
});

test('doctor still shows the lease of a killed dibs run after the same run is repeated', async () => {
  const home = cliHome();
  const { env } = stubTools({});
  const pidFile = join(scratch(), 'pid');
  let dibs: ChildProcess | undefined;
  const run = cli(home, ['run', '--take', 'phone', '--run', '1', '--', 'sh', '-c', `echo $$ > "${pidFile}"; exec sleep 60`], { env, spawned: (p) => (dibs = p) });
  await until('the command started', () => existsSync(pidFile) && readFileSync(pidFile, 'utf8').endsWith('\n'));
  dibs!.kill('SIGKILL');
  await run;
  process.kill(-Number(readFileSync(pidFile, 'utf8')), 'SIGKILL');
  expectExit(await cli(home, ['run', '--take', 'phone', '--run', '1', '--', 'true'], { env }), 0);
  const r = await cli(home, ['doctor'], { env });
  expectExit(r, 10);
  assert.deepEqual(json(r).findings.map((f: { kind: string; resource: string }) => [f.kind, f.resource]), [['dead-run-lease', 'phone']]);
});

test('outside git, a killed run whose script has ended keeps its lease while its command runs', async () => {
  const home = cliHome();
  const { env } = stubTools({});
  const dir = scratch();
  const read = (name: string) => readFileSync(join(dir, name), 'utf8');
  const written = (name: string) => existsSync(join(dir, name)) && read(name).endsWith('\n');
  // The script starts dibs run in the background and ends, as soon as the command is up.
  const script = `"$@" >/dev/null 2>&1 & echo $! > "${dir}/dibs"; while [ ! -s "${dir}/command" ] && kill -0 $!; do sleep 0.05; done`;
  const dibs = [process.execPath, '--disable-warning=ExperimentalWarning', cliPath, 'run', '--take', 'phone', '--', 'sh', '-c', `echo $$ > "${dir}/command"; exec sleep 60`];
  execFileSync('/bin/sh', ['-c', script, 'sh', ...dibs], { cwd: dir, env: { ...process.env, ...env, DIBS_HOME: home, MACHINE_HOME: home } });
  await until('the command started', () => written('command'));
  const db = openRegistry(home);
  await until('dibs noted the command', () => db.prepare('SELECT 1 FROM run_commands').get() !== undefined);
  db.close();
  const group = -Number(read('command'));
  try {
    process.kill(Number(read('dibs')), 'SIGKILL');
    assert.deepEqual(await resources(home, env), ['phone']);
    const r = await cli(home, ['doctor'], { env });
    assert.deepEqual(json(r).findings.map((f: { kind: string }) => f.kind), ['dead-run-lease']);
  } finally {
    process.kill(group, 'SIGKILL');
  }
  await until('the command ended', () => {
    try {
      return !process.kill(group, 0);
    } catch {
      return true;
    }
  });
  assert.deepEqual(await resources(home, env), []);
});

// ps can take seconds on a loaded Mac, and until it answers, the slot and the lease know their command by its process id alone.
test('a pooled dibs run outside git asks ps once for the start time of its command, for the slot and the lease', async () => {
  const home = cliHome(INVENTORY_YAML + 'pools: {build: 1}\n');
  const { bin, env } = stubTools({});
  const dir = scratch();
  writeFileSync(join(bin, 'ps'), `#!/bin/sh\necho "$*" >> "${dir}/ps"\nexec /bin/ps "$@"\n`);
  chmodSync(join(bin, 'ps'), 0o755);
  const run = cli(home, ['run', '--pool', 'build', '--take', 'phone', '--', 'sh', '-c', `echo $$ > "${dir}/command"; i=0; while [ ! -e "${dir}/end" ] && [ $i -lt 300 ]; do sleep 0.1; i=$((i+1)); done`], { env });
  const db = openRegistry(home);
  const one = (sql: string) => Object.values(db.prepare(sql).get() ?? {})[0];
  await until('dibs noted the start time of the slot', () => one('SELECT start FROM slot_starts JOIN run_commands ON command = pid || \':\' || start') !== undefined);
  db.close();
  await until('the command wrote its process id', () => existsSync(join(dir, 'command')) && readFileSync(join(dir, 'command'), 'utf8').endsWith('\n'));
  const pid = readFileSync(join(dir, 'command'), 'utf8').trim();
  writeFileSync(join(dir, 'end'), '');
  expectExit(await run, 0);
  assert.equal(readFileSync(join(dir, 'ps'), 'utf8').split('\n').filter((l) => l.endsWith(`-p ${pid}`)).length, 1);
});

test('doctor shows a checkout lease older than 24 h, and --fix does not drop it', () => {
  let now = '2026-11-16T00:00:00Z';
  const { db, deps } = setup({ now: () => now });
  take(db, inv, { type: 'checkout', id: '/wt' }, ['iphone-real'], null, deps);
  now = '2026-11-16T23:00:00Z';
  assert.deepEqual(doctor(db, inv, deps, false).findings, []);
  now = '2026-11-17T01:00:00Z';
  const report = doctor(db, inv, deps, true);
  assert.deepEqual(report.findings.map((f) => [f.kind, f.resource]), [['old-checkout-lease', 'iphone-real']]);
  assert.deepEqual(report.fixed, []);
});

// Discovery on recorded output, with a pin over a simulator and over an AVD.
function pinned(more = '', adb?: string) {
  const home = scratch();
  writeFileSync(join(home, 'inventory.yaml'), `pin: {ci-phone: ${SE}, ci-droid: Pixel_10}\n${more}`);
  mkdirSync(join(home, 'avd', 'Pixel_10.avd'), { recursive: true });
  writeFileSync(join(home, 'avd', 'Pixel_10.avd', 'config.ini'), fixture('avd/Pixel_10.config.ini'));
  const tools = stubDiscovery({
    simctl: JSON.parse(fixture('simctl-list.json')),
    capabilities: JSON.parse(fixture('capabilities.json')),
    xctrace: fixture('xctrace-devices.txt'),
    avds: ['Pixel_10'],
    adb,
  });
  const env = { ...tools.env, ANDROID_AVD_HOME: join(home, 'avd') };
  return { home, bin: tools.bin, env, dibs: (args: string[], more: Record<string, string> = {}) => cli(home, args, { env: { ...env, ...more } }) };
}

test('give takes the udid and the AVD name that take took, under a pin', async () => {
  const { home, env, dibs } = pinned();
  expectExit(await dibs(['take', SE, 'Pixel_10', '--run', 'a']), 0);
  expectExit(await dibs(['give', SE, '--run', 'b']), 4);
  expectExit(await dibs(['give', 'no-such-device', '--run', 'a']), 9);
  const given = await dibs(['give', SE, 'Pixel_10', '--run', 'a']);
  expectExit(given, 0);
  assert.deepEqual(json(given).leases.map((l: { resource: string }) => l.resource), ['ci-phone', 'ci-droid']);
  assert.deepEqual(await resources(home, env), []);
});

test('give takes the class, a|b, port and port+N that take took, and gives back only leases of the caller', async () => {
  const { home, env, dibs } = pinned();
  const words = ['ios:iphone', 'Pixel_10|no-such-avd', 'port', 'port+4000'];
  expectExit(await dibs(['take', 'ios:iphone', 'port', '--run', 'b']), 0);
  const others = await resources(home, env);
  expectExit(await dibs(['take', 'ios:iphone', 'ci-droid', 'port', 'port+4000', '--run', 'a']), 0);
  const given = await dibs(['give', ...words, '--run', 'a']);
  expectExit(given, 0);
  assert.equal(json(given).leases.length, 4);
  assert.deepEqual(await resources(home, env), others);
  for (const w of words) expectExit(await dibs(['give', w, '--run', 'a']), 9);
  expectExit(await dibs(['give', 'ios:iphone', '--force']), 9); // no owner whose lease it could mean
  assert.deepEqual(await resources(home, env), others);
});

// Source: a give by the new id, the udid or a class exited 9 once the pin of a held device was renamed.
test('give finds a lease by its device after the pin was renamed, and gives back only leases of the caller', async () => {
  const { home, env, dibs } = pinned();
  for (const [word, foreign] of [['second', 4], [SE, 4], ['ios:iphone', 9], ['second|ci-droid', 9]] as const) {
    writeFileSync(join(home, 'inventory.yaml'), `pin: {ci-phone: ${SE}}\n`);
    expectExit(await dibs(['take', 'ci-phone', '--run', 'a']), 0);
    writeFileSync(join(home, 'inventory.yaml'), `pin: {second: ${SE}, ci-droid: Pixel_10}\n`);
    expectExit(await dibs(['give', word, '--run', 'b']), foreign);
    assert.deepEqual(await resources(home, env), ['ci-phone']);
    expectExit(await dibs(['give', word, '--run', 'a']), 0);
    assert.deepEqual(await resources(home, env), []);
  }
});

// Source: CHANGELOG, a lease whose pin was moved and taken again keeps both devices until it is given back. When dibs booted the first one, the
// boot record still has that device under the pin, which now names the second.
const MOVED = withBudget('pin: {second: Pixel_10, droid: Medium_Tablet}\n');
for (const boot of [[], ['--boot', '--headless']]) {
  test(`give of one device of a lease that holds two gives nothing back, and names the lease${boot.length ? ', when dibs booted a device' : ''}`, async () => {
    const m = machine('pin: {droid: Pixel_10}\n');
    expectExit(await m.dibs(['take', 'droid', ...boot, '--run', 'a']), 0);
    writeFileSync(join(m.home, 'inventory.yaml'), MOVED);
    expectExit(await m.dibs(['take', 'droid', '--run', 'a']), 0);
    for (const [args, other] of [
      [['second', '--run', 'a'], 'Medium_Tablet'], [['second', '--force'], 'Medium_Tablet'], [['Medium_Tablet', '--run', 'a'], 'Pixel_10'], [['android:tablet', '--run', 'a'], 'Pixel_10'],
    ] as const) {
      const part = await m.dibs(['give', ...args]);
      expectExit(part, 1);
      assert.match(part.stderr, new RegExp(`the lease droid also holds ${other}: name droid`));
    }
    expectExit(await m.dibs(['give', 'second', '--run', 'b']), 4);
    assert.deepEqual(await holders(m), ['droid a']);
    expectExit(await m.dibs(['give', 'second', 'Medium_Tablet', '--run', 'a']), 0);
    assert.deepEqual(await holders(m), []);
  });
}

// Source: after a pin moved to another device, a give of the first device freed the lease of the second too, with --force that of another run.
test('give after a pin moved to a device that another run holds gives back only the lease of the device it names', async () => {
  const m = machine('pin: {droid: Pixel_10}\n');
  expectExit(await m.dibs(['take', 'droid', '--boot', '--headless', '--run', 'a']), 0);
  expectExit(await m.dibs(['take', 'Medium_Tablet', '--run', 'b']), 0);
  writeFileSync(join(m.home, 'inventory.yaml'), MOVED);
  expectExit(await m.dibs(['give', 'second', '--force']), 0);
  assert.deepEqual(await holders(m), ['Medium_Tablet b']);
});

// Source: as above; a lease under a pin was also given back by the device that the pin names now.
test('give after two pins changed places means the device each lease was taken for, and a lease by its own name', async () => {
  const m = machine('pin: {droid: Pixel_10, tab: Medium_Tablet}\n');
  expectExit(await m.dibs(['take', 'droid', 'tab', '--run', 'a']), 0);
  writeFileSync(join(m.home, 'inventory.yaml'), withBudget('pin: {tab: Pixel_10, droid: Medium_Tablet}\n'));
  expectExit(await m.dibs(['give', 'android:tablet', '--run', 'a']), 0);
  assert.deepEqual(await holders(m), ['droid a']);
  expectExit(await m.dibs(['give', 'Medium_Tablet', '--run', 'a']), 9);
  assert.deepEqual(await holders(m), ['droid a']);
  expectExit(await m.dibs(['give', 'droid|no-such-avd', '--run', 'a']), 0);
  assert.deepEqual(await holders(m), []);
});

// Source: dibs give droid exited 4 for run b, which holds the device that has the id droid now, although its dibs save and dibs take of droid
// worked: run a holds the device that had the id before, and its lease still has that name.
const listedTwo = (droid: string, tablet: string) =>
  `devices:\n  - {id: droid, platform: android, type: sim, avd: ${droid}}\n  - {id: tablet, platform: android, type: sim, avd: ${tablet}}\n`;
const droidMoved = [
  ['a pin moved', 'pin: {droid: Pixel_10}\n', 'Medium_Tablet', 'pin: {second: Pixel_10, droid: Medium_Tablet}\n'],
  ['two listed ids changed places', listedTwo('Pixel_10', 'Medium_Tablet'), 'tablet', listedTwo('Medium_Tablet', 'Pixel_10')],
] as const;
async function droidOfTwoRuns(before: string, ofB: string, after: string, ...boot: string[]) {
  const m = machine(before);
  expectExit(await m.dibs(['take', 'droid', ...boot, '--run', 'a']), 0);
  expectExit(await m.dibs(['take', ofB, ...boot, '--run', 'b']), 0);
  writeFileSync(join(m.home, 'inventory.yaml'), withBudget(`${after}tag: {droid: [bench]}\n`));
  return m;
}
for (const [what, before, ofB, after] of droidMoved) {
  test(`give of the id after ${what} ends the lease and the device of the caller that has it now, and never those of the other owner`, async () => {
    const m = await droidOfTwoRuns(before, ofB, after, '--boot', '--headless');
    expectExit(await m.dibs(['give', 'droid', '--run', 'c']), 4);
    expectExit(await m.dibs(['give', 'droid', '--run', 'b']), 0);
    assert.deepEqual(Object.values(m.tools.emus()), ['Pixel_10']);
    expectExit(await m.dibs(['give', 'droid', '--run', 'b']), 4);
    assert.deepEqual(await holders(m), ['droid a']);
  });

  for (const word of ['droid|no-such-avd', 'tag:bench']) {
    test(`give ${word} after ${what} means the device that has the id now`, async () => {
      const m = await droidOfTwoRuns(before, ofB, after);
      expectExit(await m.dibs(['give', word, '--run', 'b']), 0);
      assert.deepEqual(await holders(m), ['droid a']);
    });
  }

  // Source: README, the take answers with a second lease when the first has an old id of the device.
  test(`give of the id after ${what} gives back all that takes of the device before and after it leased`, async () => {
    const m = await droidOfTwoRuns(before, ofB, after);
    expectExit(await m.dibs(['take', 'droid', '--run', 'b']), 0);
    expectExit(await m.dibs(['give', 'droid', '--run', 'b']), 0);
    assert.deepEqual(await holders(m), ['droid a']);
  });

  // Source: README, give takes a resource by the name dibs list shows, and --force without an owner flag has no owner.
  for (const [who, flags, left] of [['no owner', [], `${ofB} b`], ['the caller as its owner', ['--run', 'b'], 'droid a']] as const) {
    test(`give --force of the id after ${what}, with ${who}, leaves ${left}`, async () => {
      const m = await droidOfTwoRuns(before, ofB, after);
      expectExit(await m.dibs(['give', 'droid', '--force', ...flags]), 0);
      assert.deepEqual(await holders(m), [left]);
    });
  }
}

// Source: versions share one registry, and before leased_devices a give by the new id worked for a device that dibs had booted.
test('give finds the lease of an older dibs, which has no recorded device, by the device it booted', async () => {
  const m = machine('pin: {droid: Pixel_10}\n');
  expectExit(await m.dibs(['take', 'droid', '--boot', '--headless', '--run', 'a']), 0);
  const db = openRegistry(m.home);
  db.prepare('DELETE FROM leased_devices').run();
  db.close();
  writeFileSync(join(m.home, 'inventory.yaml'), withBudget('pin: {second: Pixel_10}\n'));
  expectExit(await m.dibs(['give', 'second', '--run', 'a']), 0);
  assert.deepEqual(await holders(m), []);
});

test('give still counts a held phone that is unplugged by now, by a|b and by its tag', async () => {
  const { home, bin, env, dibs } = pinned('tag: {R58M123ABC: [bench]}\n', 'List of devices attached\nR58M123ABC\tdevice\n');
  expectExit(await dibs(['take', 'R58M123ABC', 'ci-phone', '--run', 'a']), 0);
  writeFileSync(join(bin, 'data', 'adb.txt'), 'List of devices attached\n');
  const vague = await dibs(['give', 'R58M123ABC|ios:iphone', '--run', 'a']);
  expectExit(vague, 1);
  assert.match(vague.stderr, /matches 2 leases of yours: R58M123ABC, ci-phone/);
  expectExit(await dibs(['give', 'tag:bench', '--run', 'a']), 0);
  assert.deepEqual(await resources(home, env), ['ci-phone']);
});

test('give takes a tag that stands on an entry of the devices list', async () => {
  const home = cliHome(INVENTORY_YAML.replace('{id: phone,', '{id: phone, tags: [bench],'));
  const { env } = stubTools({});
  expectExit(await cli(home, ['take', 'phone', 'sim', '--run', 'a'], { env }), 0);
  const vague = await cli(home, ['give', 'tag:bench|sim', '--run', 'a'], { env });
  expectExit(vague, 1);
  assert.match(vague.stderr, /matches 2 leases of yours: phone, sim/);
  expectExit(await cli(home, ['give', 'tag:bench', '--run', 'a'], { env }), 0);
  assert.deepEqual(await resources(home, env), ['sim']);
});

test('give refuses a word that more leases of the caller match than it names, and gives nothing back', () => {
  const { db, deps } = setup();
  const a = { type: 'run', id: 'a' } as const;
  take(db, inv, a, ['iphone-16', 'pixel-emu', 'port', 'port'], null, deps);
  const both = ['iphone-16', 'pixel-emu'];
  const names = (word: string) => (({ 'tag:ci': both, 'iphone-16|pixel-emu': both, 'ios:iphone': ['iphone-16'] })[word] ?? []).flatMap((id) => namesOf(inv, [], id));
  const held = () => list(db, deps).map((l) => l.resource);
  assert.throws(() => give(db, a, ['ios:iphone', 'port'], false, names), /"port" matches 2 leases .*port:19000, port:19001/);
  assert.throws(() => give(db, a, ['tag:ci'], false, names), /iphone-16, pixel-emu/);
  assert.equal(held().length, 4);
  assert.throws(() => give(db, a, ['tag:ci', 'port'], false, names), /leases of yours/); // as many words as devices, but not for them
  // Every match has a word of its own: the same word again, another one for the same devices, or a narrower one.
  for (const word of ['tag:ci', 'iphone-16|pixel-emu', 'ios:iphone', 'pixel-emu']) {
    give(db, a, ['tag:ci', word], false, names);
    assert.deepEqual(held(), ['port:19000', 'port:19001'], word);
    take(db, inv, a, both, null, deps);
  }
  give(db, a, both, false);
  give(db, a, ['port', 'port'], false, names);
  assert.deepEqual(held(), []);
});

test('a broken inventory.yaml does not stop a give of a leased name, of a port or of all leases', async () => {
  const home = cliHome();
  const { env } = stubTools({});
  expectExit(await cli(home, ['take', 'phone', 'sim', 'port', 'port', 'port', '--run', 'a'], { env }), 0);
  expectExit(await cli(home, ['take', 'emu', '--run', 'b'], { env }), 0);
  writeFileSync(join(home, 'inventory.yaml'), 'devices: [');
  for (const [word, run] of [['port:19000', 'b'], ['phone', 'c']] as const) expectExit(await cli(home, ['give', word, '--run', run], { env }), 4);
  for (const words of [['port:19000'], ['phone'], ['port', 'port'], []]) expectExit(await cli(home, ['give', ...words, '--run', 'a'], { env }), 0);
  assert.deepEqual(await resources(home, env), ['emu']);
});

// The name a pin adds to a listed device: the lease keeps the listed id.
test('give takes the pinned name of a listed device', async () => {
  const home = cliHome(INVENTORY_YAML + 'pin: {team-sim: 5C1F0A7E-9B2D-4E61-8A34-2D7B90C1E4F5}\n');
  const { env } = stubTools({});
  expectExit(await cli(home, ['take', 'sim', '--run', 'a'], { env }), 0);
  expectExit(await cli(home, ['give', 'team-sim', '--run', 'a'], { env }), 0);
  assert.deepEqual(await resources(home, env), []);
});

test('a booted record that names all or booted never reaches simctl', async () => {
  const home = cliHome();
  const tools = stubLifecycle({ simctl: JSON.parse(fixture('simctl-list.json')), capabilities: {}, xctrace: '', avds: [] });
  const dibs = (args: string[]) => cli(home, args, { env: tools.env });
  expectExit(await dibs(['take', 'phone', '--run', 'a']), 0); // creates the registry
  const db = openRegistry(home);
  const row = db.prepare("INSERT INTO booted (key, resource, platform, booted_at, idle_since, due) VALUES (?, ?, 'ios', '2026-01-01T00:00:00Z', ?, ?)");
  row.run('all', 'gone', '2026-01-01T00:00:00Z', 1); // due: the next call would end it
  row.run('booted', 'phone', null, 0); // the give of phone would end it
  db.close();
  expectExit(await dibs(['reap']), 0);
  expectExit(await dibs(['give', 'phone', '--run', 'a']), 0);
  assert.doesNotMatch(tools.callLog(), /simctl shutdown/);
});

test('give takes the serial of an adopted emulator', async () => {
  const home = cliHome();
  const { env } = stubTools({ androidBooted: { 'emulator-5554': 'avd_one' } });
  expectExit(await cli(home, ['adopt', 'emu', '--run', 'a'], { env }), 0);
  expectExit(await cli(home, ['give', 'emulator-5554', '--run', 'a'], { env }), 0);
  assert.deepEqual(await resources(home, env), []);
});

test('eval of env --format sh unsets the variables of leases given back and leaves other variables', async () => {
  const home = cliHome();
  const { env } = stubTools({});
  const evalEnv = async (vars: Record<string, string>) => {
    const sh = await cli(home, ['env', '--run', 'a', '--format', 'sh'], { env: { ...env, ...vars } });
    expectExit(sh, 0);
    const out = execFileSync('/bin/sh', ['-c', 'eval "$1"; env', 'sh', sh.stdout], { env: vars, encoding: 'utf8' });
    return Object.fromEntries(out.split('\n').filter((l) => l.startsWith('DIBS_')).map((l) => l.split('=')));
  };
  expectExit(await cli(home, ['take', 'phone', 'port', 'port+4000', '--run', 'a'], { env }), 0);
  const held = await evalEnv({ DIBS_HOME: home, DIBS_RUNS: '1:x' });
  assert.deepEqual([held.DIBS_DEVICE_PHONE, held.DIBS_PORT, held.DIBS_PORT_PLUS_4000], ['00008030-001A2B3C4D5E802E', '19000', '23000']);
  expectExit(await cli(home, ['give', '--run', 'a'], { env }), 0);
  const after = await evalEnv({ ...held, DIBS_SERIAL_EMU: 'emulator-5554' });
  assert.deepEqual(after, { DIBS_HOME: home, DIBS_RUNS: '1:x', DIBS_OWNER: 'run:a', DIBS_PORTS: '' });
});

const holdings = (stdout: string) => Object.fromEntries(stdout.split('\n').filter((l) => /^DIBS_(DEVICE|SERIAL|PORT)/.test(l)).map((l) => l.split('=')));

test('the command of dibs run sees what its owner holds now, on both platforms, and nothing inherited', async () => {
  const { dibs } = pinned();
  expectExit(await dibs(['take', 'ci-droid', '--run', 'a']), 0);
  const stale = { DIBS_PORT: '1111', DIBS_DEVICE_OLD: 'stale', DIBS_SERIAL_OLD: 'emulator-1', DIBS_PORT_PLUS_4000: '5111' };
  const r = await dibs(['run', '--take', 'ios:iphone', '--run', 'a', '--', 'env'], stale);
  expectExit(r, 0);
  const vars = holdings(r.stdout);
  assert.deepEqual([vars.DIBS_DEVICE_CI_DROID, vars.DIBS_PORTS], ['Pixel_10', '']);
  assert.equal(Object.keys(vars).filter((k) => k.startsWith('DIBS_DEVICE_')).length, 2);
  assert.deepEqual(Object.keys(stale).filter((k) => k in vars), []);
});

// The discovery of what else the owner holds lasts seconds: a signal then ends dibs before any handler exists.
test('dibs run has leased nothing while it looks for the other devices its owner holds', async () => {
  const home = scratch(); // no devices list: the simulator is one only discovery knows
  const tools = stubLifecycle({ simctl: JSON.parse(fixture('simctl-list.json')), capabilities: {}, xctrace: '', avds: [] });
  expectExit(await cli(home, ['take', SE, '--run', 'a'], { env: tools.env }), 0);
  const listings = () => tools.callLog().split('xcrun simctl list -j').length;
  const before = listings();
  writeFileSync(join(tools.bin, 'state', 'hold.txt'), 'simctl list -j\n');
  let dibs: ChildProcess | undefined;
  const run = cli(home, ['run', '--take', 'port', '--run', 'a', '--', 'true'], { env: tools.env, spawned: (p) => (dibs = p) });
  try {
    await until('the discovery started', () => listings() > before);
    dibs!.kill('SIGTERM');
  } finally {
    rmSync(join(tools.bin, 'state', 'hold.txt'));
  }
  await run;
  assert.deepEqual(await resources(home, tools.env), [SE]);
});

// The warning must name a fix that works: a pin does not change the id of a listed device (found in the review of the inventory rules).
test('two held listed ids that would share a variable get none, and the rename that dibs asks for gives each its own', async () => {
  const listing = (second: string) => `${INVENTORY_YAML}  - {id: a.b, platform: ios, type: physical, udid: 00008030-0000000000000001}\n  - {id: ${second}, platform: ios, type: physical, udid: 00008030-0000000000000002}\n`;
  const home = cliHome(listing('a_b'));
  const { env } = stubTools({});
  const dibs = (...args: string[]) => cli(home, [...args, '--run', 'a'], { env });
  expectExit(await dibs('take', 'a.b', 'a_b'), 0);
  const run = await cli(home, ['run', '--take', 'phone', '--run', 'a', '--', 'env'], { env });
  expectExit(run, 0);
  assert.deepEqual(holdings(run.stdout), { DIBS_DEVICE_PHONE: '00008030-001A2B3C4D5E802E', DIBS_PORTS: '' });
  for (const r of [run, await dibs('env')]) assert.match(r.stderr, /^dibs: a\.b and a_b would share .*: give one of them back and, once dibs list shows no lease of it, rename its id under devices: in inventory\.yaml$/m);

  expectExit(await dibs('give', 'a_b'), 0);
  writeFileSync(join(home, 'inventory.yaml'), listing('second'));
  expectExit(await dibs('take', 'second'), 0);
  const after = await dibs('env', '--format', 'sh');
  assert.equal(after.stderr, '');
  assert.match(after.stdout, /^export DIBS_DEVICE_A_B='00008030-0000000000000001'\nexport DIBS_DEVICE_SECOND='00008030-0000000000000002'$/m);
});

test('two held discovered ids that would share a variable get none, and the pin that dibs asks for gives each its own', async () => {
  const home = scratch();
  const { env } = stubDiscovery({ simctl: { devices: {} }, capabilities: {}, xctrace: '', avds: ['Pixel_10', 'Pixel.10'] });
  const dibs = (...args: string[]) => cli(home, [...args, '--run', 'a'], { env });
  expectExit(await dibs('take', 'Pixel_10', 'Pixel.10'), 0);
  const before = await dibs('env', '--format', 'sh');
  assert.doesNotMatch(before.stdout, /DIBS_DEVICE_/);
  assert.match(before.stderr, /^dibs: Pixel\.10 and Pixel_10 would share .*: pin Pixel\.10 or Pixel_10 under another id in inventory\.yaml$/m);

  writeFileSync(join(home, 'inventory.yaml'), 'pin: {ci-droid: Pixel.10}\n');
  const after = await dibs('env', '--format', 'sh');
  assert.equal(after.stderr, '');
  assert.match(after.stdout, /^export DIBS_DEVICE_CI_DROID='Pixel\.10'\nexport DIBS_DEVICE_PIXEL_10='Pixel_10'$/m);
});

// A lease held under a pin keeps the old name once the pin is renamed, and a take under the new name adds a second lease: the message must
// not lead there.
const pinnedAs = (pins: string) => {
  const home = cliHome(`pin: ${pins}\n`);
  const { env } = stubDiscovery({ simctl: { devices: {} }, capabilities: {}, xctrace: '', avds: ['Pixel_10', 'Pixel_9'] });
  return { leased: () => resources(home, env), dibs: (...args: string[]) => cli(home, args, { env }), pin: (next: string) => writeFileSync(join(home, 'inventory.yaml'), `pin: ${next}\n`) };
};

test('two held pins that would share a variable: dibs asks to give one back before its rename, and both stay with their owner', async () => {
  const { dibs, pin, leased } = pinnedAs('{ci-droid: Pixel_10, ci_droid: Pixel_9}');
  expectExit(await dibs('take', 'ci-droid', 'ci_droid', '--run', 'a'), 0);
  assert.match((await dibs('env', '--run', 'a')).stderr, /^dibs: ci-droid and ci_droid would share .*: give one of them back and, once dibs list shows no lease of it, rename its id under pin: in inventory\.yaml$/m);

  expectExit(await dibs('give', 'ci_droid', '--run', 'a'), 0);
  expectExit(await dibs('take', 'ci_droid', '--run', 'b'), 0); // faster than the rename: the list tells the reader to leave the pin
  assert.deepEqual(await leased(), ['ci-droid', 'ci_droid']);
  expectExit(await dibs('take', 'ci_droid', '--run', 'a'), 2);
  expectExit(await dibs('give', 'ci_droid', '--run', 'b'), 0);
  assert.deepEqual(await leased(), ['ci-droid']);
  pin('{ci-droid: Pixel_10, second: Pixel_9}');
  expectExit(await dibs('take', 'second', '--run', 'a'), 0);
  const after = await dibs('env', '--run', 'a', '--format', 'sh');
  assert.equal(after.stderr, '');
  assert.match(after.stdout, /^export DIBS_DEVICE_CI_DROID='Pixel_10'\nexport DIBS_DEVICE_SECOND='Pixel_9'$/m);
  for (const avd of ['Pixel_10', 'Pixel_9']) expectExit(await dibs('take', avd, '--run', 'b'), 2);
});

test('a held pin and a held AVD name that would share a variable: dibs names the one to pin, and both stay with their owner', async () => {
  const { dibs, pin } = pinnedAs('{pixel-10: Pixel_9}');
  expectExit(await dibs('take', 'pixel-10', 'Pixel_10', '--run', 'a'), 0);
  assert.match((await dibs('env', '--run', 'a')).stderr, /^dibs: Pixel_10 and pixel-10 would share .*: pin Pixel_10 under another id in inventory\.yaml$/m);

  pin('{pixel-10: Pixel_9, second: Pixel_10}');
  const after = await dibs('env', '--run', 'a', '--format', 'sh');
  assert.equal(after.stderr, '');
  assert.match(after.stdout, /^export DIBS_DEVICE_SECOND='Pixel_10'\nexport DIBS_DEVICE_PIXEL_10='Pixel_9'$/m);
  for (const avd of ['Pixel_10', 'Pixel_9']) expectExit(await dibs('take', avd, '--run', 'b'), 2);
});
