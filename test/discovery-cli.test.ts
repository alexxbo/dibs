// Intent (task "discover devices by class"): with no inventory.yaml, `dibs devices` lists discovered devices and
// `dibs take <class>` leases one by the pick rules, without ever creating, booting, cloning or erasing a device.
// The tools are stand-ins that answer with recorded output (see discovery.test.ts for the fixtures).
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { cli, errorJson, expectExit, json, scratch, stubDiscovery } from './helpers.ts';

const fixture = (name: string) => readFileSync(fileURLToPath(new URL(`./fixtures/${name}`, import.meta.url)), 'utf8');
const SE = '7DFC7024-088F-46B6-80D2-15216D206FA6';
const PRO_MAX = '0F2816C9-13A9-4464-8CA0-C37A1E18013B';
const PRO_MAX_2 = 'C70AC810-E807-4904-851E-0BDBC7884C9B'; // booted in the recording

function machine(inventory?: string) {
  const home = scratch();
  if (inventory !== undefined) writeFileSync(join(home, 'inventory.yaml'), inventory);
  for (const n of ['Pixel_10', 'Medium_Tablet']) {
    mkdirSync(join(home, 'avd', `${n}.avd`), { recursive: true });
    writeFileSync(join(home, 'avd', `${n}.avd`, 'config.ini'), fixture(`avd/${n}.config.ini`));
  }
  const tools = stubDiscovery({
    simctl: JSON.parse(fixture('simctl-list.json')),
    capabilities: JSON.parse(fixture('capabilities.json')),
    xctrace: fixture('xctrace-devices.txt'),
    avds: ['Pixel_10', 'Medium_Tablet'],
  });
  const dibs = (args: string[]) => cli(home, args, { env: { ...tools.env, ANDROID_AVD_HOME: join(home, 'avd') } });
  return { home, tools, dibs };
}

const calls = (log: string) => {
  try {
    return readFileSync(log, 'utf8');
  } catch {
    return '';
  }
};

test('CLI: devices with no inventory.yaml lists every discovered device with class, boot state, serial and lease', async () => {
  const { dibs } = machine();
  expectExit(await dibs(['take', 'ios:iphone', '--run', 'a']), 0);
  const r = await dibs(['devices']);
  expectExit(r, 0);
  const ds = json(r).devices as Record<string, unknown>[];
  const by = (id: string) => ds.find((d) => d.id === id)!;
  assert.equal(ds.length, 5 + 2 + 2); // five simulators, two AVDs, two cabled iOS devices
  assert.deepEqual([by(SE).class, by(SE).state, by(SE).lease], ['ios:iphone', 'shutdown', null]);
  assert.equal((by(PRO_MAX).lease as { owner_id: string }).owner_id, 'a'); // the first iPhone by name
  assert.deepEqual([by(PRO_MAX_2).state, by(PRO_MAX_2).lease], ['booted', null]);
  assert.deepEqual([by('Pixel_10').class, by('Medium_Tablet').class], ['android:phone', 'android:tablet']);
  assert.equal(by('00008030-00000000000000B2').type, 'physical');
});

test('CLI: a class take gives two owners two different free iPhones, never the one booted without a lease', async () => {
  const { dibs, tools } = machine();
  const take = async (run: string) => (await dibs(['take', 'ios:iphone', '--run', run]));
  const a = json(await take('a')).leases[0].resource;
  const b = json(await take('b')).leases[0].resource;
  assert.notEqual(a, b);
  assert.deepEqual([a, b].sort(), [PRO_MAX, SE].sort());
  const c = await take('c');
  expectExit(c, 2);
  assert.equal(errorJson(c).error, 'busy');
  assert.equal(json(await take('a')).leases[0].resource, a); // own lease first, taking again keeps it
  assert.doesNotMatch(calls(tools.log), /simctl (create|boot |erase|delete|clone|shutdown)|avdmanager|-wipe-data|emu kill/);
});

test('CLI: android:phone and android:tablet pick by the smallest width in config.ini', async () => {
  const { dibs } = machine();
  assert.equal(json(await dibs(['take', 'android:phone', '--run', 'a'])).leases[0].resource, 'Pixel_10');
  assert.equal(json(await dibs(['take', 'android:tablet', '--run', 'a'])).leases[0].resource, 'Medium_Tablet');
});

test('CLI: a class that matches nothing is exit 3; a runtime major that does not exist too', async () => {
  const { dibs } = machine();
  expectExit(await dibs(['take', 'ios:iphone@19', '--run', 'a']), 3);
  expectExit(await dibs(['take', 'ios:watch', '--run', 'a']), 3);
});

test('CLI: inventory.yaml overrides pin an id, exclude a device and keep the old device list working', async () => {
  const pinned = machine(`pin: {ci-phone: ${SE}}\nexclude: [${PRO_MAX}]\n`);
  assert.equal(json(await pinned.dibs(['take', 'ci-phone', '--run', 'a'])).leases[0].resource, 'ci-phone');
  expectExit(await pinned.dibs(['take', 'ios:iphone', '--run', 'b']), 2); // SE held by a, PRO_MAX excluded, PRO_MAX_2 booted without a lease

  const old = machine(`ports: {from: 19000, to: 19999}\ndisk: {dispatch_min_gb: 40, run_min_gb: 15}\ndevices:\n  - {id: sim, platform: ios, type: sim, udid: ${SE}}\n`);
  assert.equal(json(await old.dibs(['take', 'sim', '--run', 'a'])).leases[0].resource, 'sim');
  expectExit(await old.dibs(['take', 'ios:iphone', '--run', 'b']), 2); // only the listed simulator is leasable, and a holds it
  expectExit(await old.dibs(['take', PRO_MAX, '--run', 'b']), 3); // not in the old list
});
