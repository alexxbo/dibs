// Intent: the defects of the audit in how inventory.yaml is read. A devices: list and its overrides name one set of
// devices on every path, and a file that could hand one device to two owners, or would be read as something else than
// its writer meant, is refused. The tools are stand-ins that answer with recorded output.
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { loadInventory, validateInventory } from '../src/inventory.ts';
import { cli, errorJson, expectExit, json, scratch, stubDiscovery } from './helpers.ts';

const fixture = (name: string) => readFileSync(fileURLToPath(new URL(`./fixtures/${name}`, import.meta.url)), 'utf8');
const SE = '7DFC7024-088F-46B6-80D2-15216D206FA6';
const listed = `devices:\n  - {id: sim, platform: ios, type: sim, udid: ${SE}}\n`;
const pinned = `${listed}pin: {team-sim: ${SE}}\n`;

function machine(yaml: string, avds: string[] = []) {
  const home = scratch();
  const write = (text: string) => writeFileSync(join(home, 'inventory.yaml'), text);
  write(yaml);
  const tools = stubDiscovery({ simctl: JSON.parse(fixture('simctl-list.json')), capabilities: JSON.parse(fixture('capabilities.json')), xctrace: fixture('xctrace-devices.txt'), avds });
  const dibs = (args: string[]) => cli(home, args, { env: tools.env });
  const calls = () => (existsSync(tools.log) ? readFileSync(tools.log, 'utf8') : '');
  return { home, write, dibs, calls };
}

for (const first of ['sim', 'ios:iphone', 'team-sim', SE]) {
  test(`a listed device with a pin, taken as ${first}, is one lease under its listed id for every name of it`, async () => {
    const m = machine(pinned);
    const a = await m.dibs(['take', first, '--run', 'a']);
    expectExit(a, 0);
    assert.equal(json(a).leases[0].resource, 'sim');
    for (const other of ['sim', 'ios:iphone', 'team-sim', SE]) expectExit(await m.dibs(['take', other, '--run', 'b']), 2);
    assert.deepEqual(json(await m.dibs(['env', '--run', 'a'])).devices.map((d: { id: string }) => d.id), ['sim']);
  });
}

// An installed dibs stored a class take of a pinned listed device under the pin.
test('a lease stored under the pin of a listed device still holds it, and env lists it', async () => {
  const m = machine(`devices:\n  - {id: team-sim, platform: ios, type: sim, udid: ${SE}}\n`);
  expectExit(await m.dibs(['take', 'team-sim', '--run', 'a']), 0);
  m.write(pinned);
  expectExit(await m.dibs(['take', 'sim', '--run', 'b']), 2);
  assert.equal(json(await m.dibs(['env', '--run', 'a'])).devices[0].udid, SE);
});

for (const [by, name] of [['id', 'sim'], ['udid', SE], ['pin', 'team-sim']] as const) {
  test(`exclude by ${by} stops a take of a listed device by its id`, async () => {
    const m = machine(`${pinned}exclude: [${name}]\n`);
    expectExit(await m.dibs(['take', 'sim', '--run', 'a']), 3);
  });
}

test('a pin that is the id of another listed device is refused', async () => {
  const m = machine(`${listed}  - {id: other, platform: ios, type: sim, udid: ${SE.replace('7', '8')}}\npin: {other: ${SE}}\n`);
  const r = await m.dibs(['take', 'sim', '--run', 'a']);
  expectExit(r, 1);
  assert.match(errorJson(r).message, /two devices have the id "other"/);
});

const ios = (id: string, udid: string) => ({ id, platform: 'ios', type: 'sim', udid });
const avd = (id: string, name: unknown) => ({ id, platform: 'android', type: 'sim', avd: name });
const cabled = (id: string) => ({ id, platform: 'android', type: 'physical', serial: 'R5CT12' });

for (const [what, raw, message] of [
  ['one udid under two ids', { devices: [ios('a', SE), ios('b', SE.toLowerCase())] }, /devices a and b share the udid/],
  ['one avd under two ids', { devices: [avd('a', 'Pixel_10'), avd('b', 'Pixel_10')] }, /share the avd/],
  ['one serial under two ids', { devices: [cabled('a'), cabled('b')] }, /share the serial/],
  ['an unquoted serial', { devices: [{ ...cabled('a'), serial: 123 }] }, /serial must be text: put 123 in quotes/],
  ['an unquoted runtime', { devices: [{ ...ios('a', SE), runtime: 27.3 }] }, /runtime must be text/],
  ['device tags that are not a list', { devices: [{ ...ios('a', SE), tags: 'big' }] }, /tags must be a list/],
  ['a misspelt top key', { exlude: [] }, /unknown key "exlude", did you mean "exclude"\?/],
  ['a misspelt limit', { limits: { max_boted: 2 } }, /limits: unknown key "max_boted", did you mean "max_booted"\?/],
  ['a misspelt cost', { limits: { cost_gb: { andriod: 2 } } }, /did you mean "android"\?/],
  ['a misspelt port key', { ports: { from: 19000, to: 19001, form: 1 } }, /did you mean "from"\?/],
  ['a misspelt disk key', { disk: { dispatch_min_gb: 4, run_min_gb: 1, run_min: 1 } }, /did you mean "run_min_gb"\?/],
  ['a misspelt device key', { devices: [{ ...ios('a', SE), udi: SE }] }, /devices\[0\]: unknown key "udi", did you mean "udid"\?/],
  ['a list at the top', [ios('a', SE)], /inventory must be a mapping/],
  ['a cost that is not a mapping', { limits: { cost_gb: 5 } }, /limits\.cost_gb must be a mapping/],
  ['udid all', { devices: [ios('a', 'all')] }, /is not a udid/],
  ['udid booted', { devices: [ios('a', 'booted')] }, /is not a udid/],
  ['a udid that is a flag of simctl', { devices: [ios('a', '-b')] }, /is not a udid/],
  ['an avd with a path', { devices: [avd('a', 'x/../../planted')] }, /is not an AVD name/],
  ['avd all', { devices: [avd('a', 'all')] }, /is not an AVD name/],
  ['a negative disk threshold', { disk: { dispatch_min_gb: 4, run_min_gb: -1 } }, /numbers >= 0/],
  ['a disk threshold that is not a number', { disk: { dispatch_min_gb: NaN, run_min_gb: 1 } }, /numbers >= 0/],
  ['max_booted 1000000', { limits: { max_booted: 1e6 } }, /max_booted must be an integer from 1 to 100/],
  ['a memory budget beyond any Mac', { limits: { memory_budget_gb: 1e9 } }, /memory_budget_gb/],
  ['a cost beyond any Mac', { limits: { cost_gb: { ios: 1e9 } } }, /cost_gb\.ios/],
  ['idle time beyond a year', { limits: { idle_minutes: 1e9 } }, /idle_minutes/],
  ['a boot timeout no timer can hold', { limits: { boot_timeout_sec: 1e9 } }, /boot_timeout_sec/],
] as const) {
  test(`inventory.yaml with ${what} is refused`, () => {
    assert.throws(() => validateInventory(raw), message);
  });
}

// The bounds must leave room for a real setup: more devices than the defaults, and a cabled iPhone, whose udid has one dash.
test('the example inventory and a listed one with a cabled iPhone and limits above the defaults load', () => {
  loadInventory(fileURLToPath(new URL('../inventory.example.yaml', import.meta.url)));
  validateInventory({ devices: [{ id: 'p', platform: 'ios', type: 'physical', udid: '00008030-001A2B3C4D5E802E' }, cabled('m')], limits: { max_booted: 8, memory_budget_gb: 28 } });
});

test('CLI: udid: all is refused before any tool runs', async () => {
  const m = machine('devices:\n  - {id: x, platform: ios, type: sim, udid: all}\n');
  expectExit(await m.dibs(['take', 'x', '--boot', '--run', 'a']), 1);
  assert.equal(m.calls(), '');
});

for (const name of ['constructor', 'toString', '__proto__']) {
  test(`CLI: ${name} is no pool unless inventory.yaml names it`, async () => {
    const m = machine(listed);
    expectExit(await m.dibs(['run', '--pool', name, '--run', 'a', '--', '/usr/bin/true']), 3);
  });
}

test('CLI: devices gives an emulator named like a built-in property no tags', async () => {
  const m = machine('', ['constructor']);
  const r = await m.dibs(['devices']);
  expectExit(r, 0);
  assert.equal(json(r).devices.find((d: { id: string }) => d.id === 'constructor').tags, undefined);
});

// Two names of one device under different keys, or a pin of a pin: only one would reach it.
for (const [what, pin] of [['one key', `{a: ${SE}, b: ${SE}}`], ['two keys', `{a: sim, b: ${SE}}`], ['a pin', `{a: ${SE}, b: a}`], ['one udid in two cases', `{a: ${SE}, b: ${SE.toLowerCase()}}`]]) {
  test(`two pins of one device, by ${what}, are refused`, async () => {
    const m = machine(`${listed}pin: ${pin}\n`);
    const r = await m.dibs(['take', 'sim', '--run', 'a']);
    expectExit(r, 1);
    assert.match(errorJson(r).message, /pins "a" and "b" name one device/);
  });
}

// An installed dibs stored a take under the pin; a call that names only ports must still read it through the overrides.
test('CLI: run --take port gives the device variables of a lease stored under the pin', async () => {
  const m = machine(`devices:\n  - {id: team-sim, platform: ios, type: sim, udid: ${SE}}\n`);
  expectExit(await m.dibs(['take', 'team-sim', '--run', 'a']), 0);
  m.write(pinned);
  // Only this variable: a failure prints stdout, and the whole environment may hold keys of whoever runs the tests.
  const r = await m.dibs(['run', '--take', 'port', '--run', 'a', '--', '/usr/bin/printenv', 'DIBS_DEVICE_SIM']);
  expectExit(r, 0);
  assert.equal(r.stdout, `${SE}\n`);
});

// Intent, for the tests below: a udid in lower case names the simulator that simctl reports in upper case.
const lower = SE.toLowerCase();
const BOOTED = 'C70AC810-E807-4904-851E-0BDBC7884C9B'; // by someone else, in the recording

for (const [what, udid] of [['simulator', SE], ['cabled iPhone', '00008030-00000000000000B2']] as const) {
  test(`CLI: exclude by a lower-case udid stops a take of a ${what}`, async () => {
    expectExit(await machine(`exclude: [${udid.toLowerCase()}]\n`).dibs(['take', udid, '--run', 'a']), 3);
  });
}

test('CLI: a pin named as the lower-case udid of another simulator is refused', async () => {
  const r = await machine(`pin: {${BOOTED.toLowerCase()}: ${SE}}\n`).dibs(['take', SE, '--run', 'a']);
  expectExit(r, 1);
  assert.match(errorJson(r).message, /two devices have the id/);
});

test('CLI: a tag on a lower-case udid is on that simulator', async () => {
  const r = await machine(`tag: {${lower}: [mine]}\n`).dibs(['take', 'tag:mine', '--run', 'a']);
  expectExit(r, 0);
  assert.equal(json(r).leases[0].resource, SE);
});

test('CLI: a pin of a lower-case udid is one device with the udid, also for a lease from before the pin', async () => {
  const m = machine('');
  expectExit(await m.dibs(['take', SE, '--run', 'a']), 0);
  m.write(`pin: {ci: ${lower}}\n`);
  expectExit(await m.dibs(['take', 'ci', '--run', 'b']), 2);
  expectExit(await m.dibs(['give', 'ci', '--run', 'a']), 0);
  const r = await m.dibs(['take', 'ci', '--run', 'b']);
  expectExit(r, 0);
  assert.equal(json(r).leases[0].resource, 'ci');
  expectExit(await m.dibs(['give', SE, '--run', 'b']), 0);
});

test('CLI: a simulator listed by a lower-case udid is refused while someone else runs it', async () => {
  const m = machine(`devices:\n  - {id: sim, platform: ios, type: sim, udid: ${BOOTED.toLowerCase()}}\n`);
  expectExit(await m.dibs(['take', 'sim', '--run', 'a']), 6);
});

for (const [what, yaml] of [['a simulator of no list', ''], ['a listed simulator', listed.replace(SE, lower)]] as const) {
  test(`CLI: take and give accept the lower-case udid of ${what}, and env prints it as simctl does`, async () => {
    const m = machine(yaml);
    expectExit(await m.dibs(['take', lower, '--run', 'a']), 0);
    assert.equal(json(await m.dibs(['env', '--run', 'a'])).devices[0].udid, SE);
    expectExit(await m.dibs(['give', lower, '--run', 'a']), 0);
  });
}
