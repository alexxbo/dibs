// Intent: with no inventory.yaml, `dibs devices` lists discovered devices and
// `dibs take <class>` leases one by the pick rules, without ever creating, booting, cloning or erasing a device.
// The tools are stand-ins that answer with recorded output (see discovery.test.ts for the fixtures).
import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, rmSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { cli, errorJson, expectExit, json, scratch, stubDiscovery, stubLifecycle, until } from './helpers.ts';

const fixture = (name: string) => readFileSync(fileURLToPath(new URL(`./fixtures/${name}`, import.meta.url)), 'utf8');
const SE = '7DFC7024-088F-46B6-80D2-15216D206FA6';
const PRO_MAX = '0F2816C9-13A9-4464-8CA0-C37A1E18013B';
const PRO_MAX_2 = 'C70AC810-E807-4904-851E-0BDBC7884C9B'; // booted in the recording

function machine(inventory?: string, edit: (simctl: any) => void = () => {}) {
  const home = scratch();
  if (inventory !== undefined) writeFileSync(join(home, 'inventory.yaml'), inventory);
  for (const n of ['Pixel_10', 'Medium_Tablet']) {
    mkdirSync(join(home, 'avd', `${n}.avd`), { recursive: true });
    writeFileSync(join(home, 'avd', `${n}.avd`, 'config.ini'), fixture(`avd/${n}.config.ini`));
  }
  const simctl = JSON.parse(fixture('simctl-list.json'));
  edit(simctl);
  const tools = stubDiscovery({
    simctl,
    capabilities: JSON.parse(fixture('capabilities.json')),
    xctrace: fixture('xctrace-devices.txt'),
    avds: ['Pixel_10', 'Medium_Tablet'],
  });
  const script = (name: string, body: string) => {
    writeFileSync(join(tools.bin, name), `#!/bin/sh\n${body}\n`);
    chmodSync(join(tools.bin, name), 0o755);
  };
  const dibs = (args: string[]) => cli(home, args, { env: { ...tools.env, ANDROID_AVD_HOME: join(home, 'avd') } });
  return { home, tools, dibs, script };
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

const NO_XCODE = 'echo \'xcrun: error: unable to find utility "simctl", not a developer tool or in PATH\' >&2; exit 72';

test('CLI: a Mac without Xcode (xcrun exits 72) lists Android devices and warns; a class take for iOS is exit 8', async () => {
  const m = machine();
  m.script('xcrun', NO_XCODE);
  const r = await m.dibs(['devices']);
  expectExit(r, 0);
  assert.deepEqual((json(r).devices as { platform: string }[]).map((d) => d.platform), ['android', 'android']);
  assert.match(json(r).warnings[0], /ios not listed/);
  assert.equal(json(await m.dibs(['take', 'Pixel_10', '--run', 'a'])).leases[0].resource, 'Pixel_10');
  const c = await m.dibs(['take', 'ios:iphone', '--run', 'a']);
  expectExit(c, 8);
  assert.equal(errorJson(c).error, 'probe-failed');
});

test('CLI: without the emulator binary adb still lists cabled phones, and android:phone is exit 8', async () => {
  const m = machine();
  rmSync(join(m.tools.bin, 'emulator'));
  writeFileSync(join(m.tools.bin, 'data', 'adb.txt'), 'List of devices attached\nR58M123ABC\tdevice\n');
  const r = await m.dibs(['devices']);
  expectExit(r, 0);
  assert.ok((json(r).devices as { id: string }[]).some((d) => d.id === 'R58M123ABC'));
  assert.match(json(r).warnings.join(), /AVDs not listed/);
  expectExit(await m.dibs(['take', 'android:phone', '--run', 'a']), 8);
});

test('CLI: probes run only for what the call needs', async () => {
  const none = machine();
  expectExit(await none.dibs(['take', 'port', 'port+4000', '--run', 'a']), 0);
  assert.equal(calls(none.tools.log), ''); // a port names no device

  const classTake = machine();
  expectExit(await classTake.dibs(['take', 'ios:iphone', '--run', 'a']), 0);
  assert.doesNotMatch(calls(classTake.tools.log), /xctrace|adb|emulator/); // a class never matches a cabled device

  const listed = machine(`devices:\n  - {id: phone, platform: ios, type: physical, udid: 00008030-001A2B3C4D5E802E}\n`);
  expectExit(await listed.dibs(['take', 'phone', '--run', 'a']), 0);
  expectExit(await listed.dibs(['env', '--run', 'a']), 0);
  assert.equal(calls(listed.tools.log), ''); // a listed inventory already holds every field these read
  expectExit(await listed.dibs(['doctor']), 0);
  // doctor reads only the two simctl lists of its hygiene check: no discovery, adb, lsof or xctrace
  assert.equal(calls(listed.tools.log), 'xcrun simctl list devices -j\nxcrun simctl runtime list -j\n');
});

test('CLI: doctor reports a failing discovery probe as a finding with exit 10, not exit 8', async () => {
  const m = machine();
  m.script('xcrun', 'exit 1');
  const r = await m.dibs(['doctor']);
  expectExit(r, 10);
  assert.equal(json(r).findings[0].kind, 'probe-failed');
});

test('CLI: a lease taken by udid still holds the simulator after a pin is added over it', async () => {
  const m = machine();
  expectExit(await m.dibs(['take', SE, '--run', 'a']), 0);
  writeFileSync(join(m.home, 'inventory.yaml'), `pin: {ci-phone: ${SE}}\n`);
  const b = await m.dibs(['take', 'ci-phone', '--run', 'b']);
  expectExit(b, 2);
  assert.match(errorJson(b).message, /run a/);
  const d = (json(await m.dibs(['devices'])).devices as { id: string; lease: { owner_id: string } | null }[]).find((x) => x.id === 'ci-phone')!;
  assert.equal(d.lease?.owner_id, 'a');
  expectExit(await m.dibs(['take', 'ios:iphone', '--run', 'b']), 0); // the other free iPhone, not the held one
  assert.equal(json(await m.dibs(['list'])).leases.length, 2);
});

test('CLI: a simulator that is booting or shutting down is not free for a class take', async () => {
  const m = machine(undefined, (s) => {
    for (const d of s.devices['com.apple.CoreSimulator.SimRuntime.iOS-27-3']) if (d.udid === PRO_MAX) d.state = 'Booting';
  });
  assert.equal(json(await m.dibs(['take', 'ios:iphone', '--run', 'a'])).leases[0].resource, SE);
  expectExit(await m.dibs(['take', 'ios:iphone', '--run', 'b']), 2);
  expectExit(await m.dibs(['take', PRO_MAX, '--run', 'b']), 6);
});

// Intent: cheap boards that report one serial must not break the calls of every agent.
test('CLI: two cabled Android devices with one serial are listed once with a warning, and other takes work', async () => {
  const { dibs, tools } = machine();
  const twice = 'List of devices attached\n0123456789ABCDEF\tdevice\n0123456789ABCDEF\tdevice\n';
  writeFileSync(join(tools.bin, 'data', 'adb.txt'), twice);
  const r = await dibs(['devices']);
  expectExit(r, 0);
  assert.equal(json(r).devices.filter((d: { id: string }) => d.id === '0123456789ABCDEF').length, 1);
  assert.match(json(r).warnings.join(), /0123456789ABCDEF/);
  expectExit(await dibs(['take', SE, '--run', 'a']), 0);
});

// Intent: every entry of `dibs devices` has the class, name and state the README gives it.
test('CLI: a listed device that discovery does not find has class null, a name and state unknown', async () => {
  const { dibs } = machine(`devices:
  - {id: sim, platform: ios, type: sim, udid: ${SE}}
  - {id: tablet, platform: ios, type: physical, udid: 00008030-0000000000000FFF}
`);
  const r = await dibs(['devices']);
  expectExit(r, 0);
  const [sim, tablet] = json(r).devices as Record<string, unknown>[];
  assert.deepEqual([sim!.class, sim!.state], ['ios:iphone', 'shutdown']);
  assert.deepEqual([tablet!.class, tablet!.name, tablet!.state], [null, 'tablet', 'unknown']);
});

// Source: audit finding cli-3: the tools of the platform a call does not use must not decide whether it works.
test('CLI: a broken adb does not fail take, env, devices and adopt of an iOS simulator by udid', async () => {
  const { dibs, script } = machine();
  script('adb', 'echo "cannot connect to daemon" >&2; exit 1');
  expectExit(await dibs(['take', SE, '--run', 'a']), 0);
  expectExit(await dibs(['take', 'port', '--run', 'p']), 0);
  expectExit(await dibs(['env', '--run', 'p']), 0);
  const env = await dibs(['env', '--run', 'a']);
  expectExit(env, 0);
  assert.equal(json(env).devices[0].udid, SE);
  const devices = await dibs(['devices']);
  expectExit(devices, 0);
  assert.match(json(devices).warnings.join(), /android not listed: adb probe failed/);
  assert.ok(json(devices).devices.some((d: { id: string }) => d.id === SE));
  expectExit(await dibs(['adopt', PRO_MAX_2, '--run', 'a']), 0);
  // What only the broken platform could answer is still its error, never "not a known device".
  for (const selector of ['Pixel_10', 'android:phone', `ios:iphone|Pixel_10`]) expectExit(await dibs(['take', selector, '--run', 'b']), 8);
});

test('CLI: a broken simctl does not fail take of an emulator by AVD name, and env names the platform it could not list', async () => {
  const { dibs, script } = machine();
  expectExit(await dibs(['take', SE, '--run', 'a']), 0);
  script('xcrun', 'echo "CoreSimulator is broken" >&2; exit 1');
  expectExit(await dibs(['take', 'Pixel_10', '--run', 'a']), 0);
  const env = await dibs(['env', '--run', 'a']);
  expectExit(env, 0);
  assert.deepEqual(json(env).devices.map((d: { id: string }) => d.id), ['Pixel_10']);
  assert.match(json(env).warnings.join(), /ios not listed: simctl probe failed/);
  const sh = await dibs(['env', '--run', 'a', '--format', 'sh']);
  expectExit(sh, 0);
  assert.match(sh.stderr, /ios not listed/);
  assert.doesNotMatch(sh.stdout, /not listed/);
});

// Source: review of the same change; a tool that does not answer says nothing about what the owner holds.
test('CLI: env --format sh with a broken adb keeps the variables of a held emulator and unsets those of no lease', async () => {
  const { dibs, script, tools, home } = machine();
  expectExit(await dibs(['take', SE, 'Pixel_10', '--run', 'a']), 0);
  // Pinned after the take: the caller has the variable under the pin's name, the lease is under the AVD name.
  writeFileSync(join(home, 'inventory.yaml'), 'pin: {phone: Pixel_10}\n');
  script('adb', 'echo "cannot connect to daemon" >&2; exit 1');
  const earlier = { DIBS_DEVICE_PIXEL_10: 'Pixel_10', DIBS_SERIAL_PIXEL_10: 'emulator-5554', DIBS_DEVICE_PHONE: 'Pixel_10', DIBS_DEVICE_MEDIUM_TABLET: 'Medium_Tablet' };
  const r = await cli(home, ['env', '--run', 'a', '--format', 'sh'], { env: { ...tools.env, ANDROID_AVD_HOME: join(home, 'avd'), ...earlier } });
  expectExit(r, 0);
  assert.match(r.stderr, /android not listed/);
  assert.deepEqual(r.stdout.split('\n').filter((l) => l.startsWith('unset ')), ['unset DIBS_DEVICE_MEDIUM_TABLET']);
});

// Source: dibs env told a run the emulator of another run, because a pin had moved to it. With a broken adb only the caller's value tells
// whose device a variable names. The leases of dibs 0.3.0 have no recorded device.
const setEarlier = async ({ tools, home }: ReturnType<typeof machine>, value: string, id = 'DROID') => {
  const earlier = { [`DIBS_DEVICE_${id}`]: value, [`DIBS_SERIAL_${id}`]: 'emulator-5554' };
  const r = await cli(home, ['env', '--run', 'a', '--format', 'sh'], { env: { ...tools.env, ANDROID_AVD_HOME: join(home, 'avd'), ...earlier } });
  expectExit(r, 0);
  return r.stdout.split('\n').filter((l) => /^unset |_(DROID|SECOND)=/.test(l));
};
for (const recorded of [true, false]) {
  test(`CLI: after a pin moved, env --format sh with a broken adb keeps only the variables of its own emulator${recorded ? '' : ', also without recorded devices'}`, async () => {
    const m = machine('pin: {droid: Pixel_10}\n');
    expectExit(await m.dibs(['take', 'droid', SE, '--run', 'a']), 0);
    expectExit(await m.dibs(['take', 'Medium_Tablet', '--run', 'b']), 0);
    if (!recorded) {
      const db = new DatabaseSync(join(m.home, 'leases.db'));
      db.exec('DELETE FROM leased_devices');
      db.close();
    }
    writeFileSync(join(m.home, 'inventory.yaml'), 'pin: {second: Pixel_10, droid: Medium_Tablet}\n');
    m.script('adb', 'echo "cannot connect to daemon" >&2; exit 1');
    assert.deepEqual(await setEarlier(m, 'Pixel_10'), []);
    assert.deepEqual(await setEarlier(m, 'Medium_Tablet'), ['unset DIBS_DEVICE_DROID DIBS_SERIAL_DROID']);
    // Set after the move. Without a record nothing tells that the lease is for this device.
    if (recorded) assert.deepEqual(await setEarlier(m, 'Pixel_10', 'SECOND'), []);
  });
}

// Source: review of this change; DIBS_SERIAL_ is the serial of the device in DIBS_DEVICE_ (README). The owner holds both devices of the pin.
test('CLI: env --format sh with a broken adb unsets the serial of an emulator whose pin is exported for a simulator', async () => {
  const m = machine('pin: {droid: Pixel_10}\n');
  expectExit(await m.dibs(['take', 'droid', '--run', 'a']), 0);
  writeFileSync(join(m.home, 'inventory.yaml'), `pin: {droid: ${SE}}\n`);
  expectExit(await m.dibs(['take', 'droid', '--run', 'a']), 0);
  m.script('adb', 'echo "cannot connect to daemon" >&2; exit 1');
  assert.deepEqual(await setEarlier(m, 'Pixel_10'), ['unset DIBS_SERIAL_DROID', `export DIBS_DEVICE_DROID='${SE}'`]);
});

// Source: the same report. The name of the lease is on a simulator now, and only the Android tools can name the emulator.
test('CLI: env names the emulator of a lease whose pin moved to a simulator of another run', async () => {
  const { dibs, home } = machine('pin: {phone: Pixel_10}\n');
  expectExit(await dibs(['take', 'phone', '--run', 'a']), 0);
  expectExit(await dibs(['take', SE, '--run', 'b']), 0);
  writeFileSync(join(home, 'inventory.yaml'), `pin: {phone: ${SE}}\n`);
  const r = await dibs(['env', '--run', 'a']);
  expectExit(r, 0);
  assert.deepEqual(json(r).devices.map((d: { id: string; avd?: string }) => [d.id, d.avd]), [['Pixel_10', 'Pixel_10']]);
});

// Source: review of the same change; a missing tool is only a warning, so it must not hide that nothing could be listed.
test('CLI: devices exits 8 when simctl fails and there are no Android tools, so it could list nothing', async () => {
  const { dibs, script, tools } = machine();
  script('xcrun', 'echo "CoreSimulator is broken" >&2; exit 1');
  rmSync(join(tools.bin, 'adb'));
  rmSync(join(tools.bin, 'emulator'));
  expectExit(await dibs(['devices']), 8);
});

// Source: audit finding cli-3 and its review: a take by udid works with a broken adb, and the command is told what it
// is not given.
test('CLI: run --take by udid with a broken adb starts the command and names the platform it could not list', async () => {
  const { dibs, script } = machine();
  expectExit(await dibs(['take', 'Pixel_10', '--run', 'a']), 0);
  script('adb', 'echo "cannot connect to daemon" >&2; exit 1');
  const r = await dibs(['run', '--take', SE, '--run', 'a', '--', '/usr/bin/env']);
  expectExit(r, 0);
  assert.match(r.stdout, new RegExp(`=${SE}$`, 'm'));
  assert.match(r.stderr, /android not listed: adb probe failed/);
});

// Source: review of the same change; the look for what else the owner holds asks simctl again.
test('CLI: run --take keeps the variables of its device when the second look at its platform fails', async () => {
  const { home, dibs, script, tools } = machine();
  expectExit(await dibs(['take', 'Pixel_10', '--run', 'a']), 0);
  const seen = join(home, 'listed');
  script('xcrun', `if [ "$*" = "simctl list -j" ]; then [ -e "${seen}" ] && exit 1; : > "${seen}"; cat "${join(tools.bin, 'data', 'simctl.json')}"; else cat "${join(tools.bin, 'data', 'booted.json')}"; fi`);
  const r = await dibs(['run', '--take', SE, '--run', 'a', '--', '/usr/bin/env']);
  expectExit(r, 0);
  assert.match(r.stdout, new RegExp(`=${SE}$`, 'm'));
});

// Source: review of the same change; a reap that claims an idle device and then cannot write its end must not leave it
// leased to the live call.
test('CLI: take --wait gets the idle device that its own reap could not record as shut down', async () => {
  const m = stubLifecycle({
    simctl: JSON.parse(fixture('simctl-list.json')),
    capabilities: JSON.parse(fixture('capabilities.json')),
    xctrace: fixture('xctrace-devices.txt'),
    avds: [],
  });
  const home = scratch();
  const dibs = (args: string[]) => cli(home, args, { env: m.env });
  expectExit(await dibs(['take', SE, '--boot', '--run', 'a']), 0);
  expectExit(await dibs(['give', '--run', 'a', '--keep-booted']), 0);
  const db = new DatabaseSync(join(home, 'leases.db'));
  db.exec("UPDATE booted SET idle_since = '2000-01-01T00:00:00Z'");
  m.set('hold-shutdown.txt');
  const call = dibs(['take', SE, '--wait', '30', '--run', 'b']);
  await until('the reap shuts the device down', () => /simctl shutdown/.test(m.callLog()));
  db.exec('BEGIN IMMEDIATE');
  rmSync(join(m.state, 'hold-shutdown.txt'));
  await new Promise((res) => setTimeout(res, 17_000)); // past the wait of the write that records the shutdown
  db.exec('ROLLBACK');
  db.close();
  expectExit(await call, 0);
});
