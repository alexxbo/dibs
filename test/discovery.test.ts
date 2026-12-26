// Intent: list iOS simulators, Android AVDs and cabled
// phones with class, boot state and serial, from recorded `simctl`, `emulator`, `adb` and `xctrace` output.
// Fixtures: test/fixtures hold real output of `xcrun simctl list -j` (devices trimmed to five, paths dropped) and
// of `plutil` on the capabilities.plist of the device types (displays only), real AVD config.ini keys and the
// `xctrace` layout with replaced names and ids. The older iOS runtime below is a copy of the recorded one.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { parse } from 'yaml';
import { buildCatalog, resolve } from '../src/catalog.ts';
import { discover, parseAvdConfig, parseSimctl, parseXctrace, smallestWidthDp, type Io, type SimctlCatalog } from '../src/discover.ts';
import { MachineError } from '../src/errors.ts';
import { validateInventory, type Device } from '../src/inventory.ts';

const fixture = (name: string) => readFileSync(fileURLToPath(new URL(`./fixtures/${name}`, import.meta.url)), 'utf8');
const simctl = JSON.parse(fixture('simctl-list.json')) as SimctlCatalog;
const caps = JSON.parse(fixture('capabilities.json')) as Record<string, never>;
const capsOf = (t: { identifier: string }) => caps[simctl.devicetypes!.find((x) => x.identifier === t.identifier)!.name!] ?? null;

const SE = '7DFC7024-088F-46B6-80D2-15216D206FA6';
const PRO_MAX_2 = 'C70AC810-E807-4904-851E-0BDBC7884C9B';
const DUO = 'A89D554C-9D80-45CD-B9B3-B6CF2CD9CAEB';
const IPAD = '50A1EA9F-EFD4-4E30-93F4-8450964E97D8';

const byId = (ds: Device[], id: string) => ds.find((d) => d.id === id)!;

test('iOS: an iPhone has one integrated display; the iPhone Duo with two and the iPad are not iPhones', () => {
  const ds = parseSimctl(simctl, capsOf);
  assert.equal(byId(ds, SE).class, 'ios:iphone');
  assert.equal(byId(ds, DUO).class, null);
  assert.equal(byId(ds, IPAD).class, 'ios:ipad');
  assert.equal(ds.filter((d) => d.class === 'ios:iphone').length, 3);
});

test('iOS: unreadable capabilities.plist makes a type unsuitable, not an error', () => {
  const ds = parseSimctl(simctl, () => null);
  assert.equal(ds.filter((d) => d.class === 'ios:iphone').length, 0);
  assert.equal(byId(ds, IPAD).class, 'ios:ipad');
});

test('iOS: boot state follows simctl, an unavailable simulator is not listed', () => {
  const copy = structuredClone(simctl);
  copy.devices!['com.apple.CoreSimulator.SimRuntime.iOS-27-3']![0]!.isAvailable = false;
  const gone = copy.devices!['com.apple.CoreSimulator.SimRuntime.iOS-27-3']![0]!.udid;
  const ds = parseSimctl(copy, capsOf);
  assert.equal(ds.some((d) => d.id === gone), false);
  assert.equal(byId(ds, PRO_MAX_2).state, 'booted');
  assert.equal(byId(ds, SE).state, 'shutdown');
});

test('iOS: newest runtime first, and @major picks that runtime', () => {
  const older = structuredClone(simctl);
  const rt = older.runtimes![0]!;
  older.runtimes!.unshift({ ...rt, identifier: 'com.apple.CoreSimulator.SimRuntime.iOS-26-4', version: '26.4' });
  older.devices!['com.apple.CoreSimulator.SimRuntime.iOS-26-4'] = [{ udid: 'OLD-SE', name: 'iPhone SE (3rd generation)', state: 'Shutdown', isAvailable: true, deviceTypeIdentifier: older.devices!['com.apple.CoreSimulator.SimRuntime.iOS-27-3']!.find((d) => d.udid === SE)!.deviceTypeIdentifier }];
  const ds = parseSimctl(older, capsOf);
  const phones = ds.filter((d) => d.class === 'ios:iphone').map((d) => d.runtime);
  assert.deepEqual(phones, ['27.3', '27.3', '27.3', '26.4']);
  assert.deepEqual(resolve(ds, 'ios:iphone@26').map((d) => d.id), ['OLD-SE']);
  assert.equal(resolve(ds, 'ios:iphone@27').length, 3);
  assert.equal(resolve(ds, 'ios:iphone')[0]!.runtime, '27.3');
});

test('Android: a smallest width under 600 dp is a phone, 600 is a tablet, an unreadable config has no class', () => {
  assert.equal(parseAvdConfig('Pixel_10', fixture('avd/Pixel_10.config.ini')).class, 'android:phone');
  assert.equal(parseAvdConfig('Medium_Tablet', fixture('avd/Medium_Tablet.config.ini')).class, 'android:tablet');
  assert.equal(parseAvdConfig('gone', null).class, null);
  assert.ok(Math.abs(smallestWidthDp(1080, 2424, 420)! - 411.43) < 0.01);
  const edge = (w: number) => parseAvdConfig('e', `hw.lcd.width=${w}\nhw.lcd.height=2000\nhw.lcd.density=160\n`).class;
  assert.equal(edge(599), 'android:phone');
  assert.equal(edge(600), 'android:tablet');
});

test('Android: the AVD name, display name and API level come from config.ini', () => {
  assert.deepEqual(parseAvdConfig('Pixel_10', fixture('avd/Pixel_10.config.ini')), { class: 'android:phone', name: 'Pixel 10', runtime: '37' });
});

// xctrace prints the name the owner gave the device, so only a name that starts with iPhone or iPad gives a class.
test('iOS: only the online section lists cabled devices, and the Mac is not one', () => {
  const ds = parseXctrace(fixture('xctrace-devices.txt'));
  assert.deepEqual(ds.map((d) => [d.name, d.class, d.type]), [['iPhone 16', 'ios:iphone', 'physical'], ['Work iPad', null, 'physical']]);
});

// An Io that answers from the recorded output; any other command is a failed test, never a real probe.
const io = (over: Partial<Io> & { adb?: string; emulatorOut?: string; wm?: Record<string, string> } = {}): Io => ({
  tool: (_tool, cmd, args) => {
    const line = [cmd, ...args].join(' ');
    if (line === 'xcrun simctl list -j') return JSON.stringify(simctl);
    if (cmd === 'plutil') {
      const name = /DeviceTypes\/(.+)\.simdevicetype/.exec(args[4]!)![1]!;
      return JSON.stringify(caps[name]);
    }
    if (line === 'xcrun xctrace list devices') return fixture('xctrace-devices.txt');
    if (line.endsWith('-list-avds')) return over.emulatorOut ?? 'Pixel_10\nMedium_Tablet\n';
    if (line === 'adb devices') return over.adb ?? 'List of devices attached\n';
    const m = /^adb -s (\S+) shell (.+)$/.exec(line);
    if (m) return over.wm?.[m[2]!] ?? '';
    throw new Error(`unexpected probe: ${line}`);
  },
  readFile: (p) => (p.endsWith('Pixel_10.avd/config.ini') ? fixture('avd/Pixel_10.config.ini') : p.endsWith('Medium_Tablet.avd/config.ini') ? fixture('avd/Medium_Tablet.config.ini') : null),
  avdHome: '/avd',
  emulatorBin: 'emulator',
  running: () => new Map(),
  ...over,
});

test('Android: a running emulator is booted and carries its adb serial; a cabled phone is classed by its screen', () => {
  const adb = 'List of devices attached\nemulator-5554\tdevice\nR58M123ABC\tdevice\nR58M999\tunauthorized\n';
  const r = discover(new Set(['android']), io({ adb, running: () => new Map([['Pixel_10', 'emulator-5554']]), wm: { 'wm size': 'Physical size: 1080x2400', 'wm density': 'Physical density: 420', 'getprop ro.product.model': 'Pixel 7' } }), false);
  const pixel = byId(r.devices, 'Pixel_10');
  assert.deepEqual([pixel.state, pixel.serial, pixel.type], ['booted', 'emulator-5554', 'sim']);
  assert.equal(byId(r.devices, 'Medium_Tablet').state, 'shutdown');
  const phone = byId(r.devices, 'R58M123ABC');
  assert.deepEqual([phone.type, phone.class, phone.name, phone.serial], ['physical', 'android:phone', 'Pixel 7', 'R58M123ABC']);
  assert.equal(r.devices.some((d) => d.id === 'R58M999'), false);
  assert.match(r.warnings.join(), /R58M999 is unauthorized/);
});

test('discovery: a missing tool is a warning only when the caller tolerates it, and any other failure is an error', () => {
  const missing = io({ tool: () => { throw new MachineError('probe-failed', 'simctl probe missing: xcrun is not installed', { tool: 'simctl', kind: 'missing' }); } });
  assert.throws(() => discover(new Set(['ios']), missing, false), /missing/);
  const r = discover(new Set(['ios']), missing, true);
  assert.deepEqual(r.devices, []);
  assert.match(r.warnings[0]!, /ios not listed/);
  const broken = io({ tool: () => { throw new MachineError('probe-failed', 'simctl probe timeout', { tool: 'simctl', kind: 'timeout' }); } });
  assert.throws(() => discover(new Set(['ios']), broken, true), /timeout/);
});

const found = (): Device[] => [...parseSimctl(simctl, capsOf), ...parseXctrace(fixture('xctrace-devices.txt'))];
const inv = (o: object) => validateInventory(o);

test('selector: id, udid, avd name and serial name a device; a class never picks a cabled phone', () => {
  const ds = [...found(), { id: 'Pixel_10', platform: 'android', type: 'sim', avd: 'Pixel_10', class: 'android:phone', state: 'shutdown' } as Device];
  assert.deepEqual(resolve(ds, SE).map((d) => d.id), [SE]);
  assert.deepEqual(resolve(ds, 'Pixel_10').map((d) => d.id), ['Pixel_10']);
  assert.deepEqual(resolve(ds, 'android:phone').map((d) => d.id), ['Pixel_10']);
  assert.equal(resolve(ds, 'ios:iphone').some((d) => d.type === 'physical'), false);
  assert.deepEqual(resolve(ds, '00008030-00000000000000B2').map((d) => d.name), ['iPhone 16']);
  assert.deepEqual(resolve(ds, 'ios:watch'), []);
});

test('inventory overrides: exclude hides a device, pin gives a stable id, tag adds a selector', () => {
  const cat = buildCatalog(inv({ exclude: [DUO], pin: { 'ci-phone': SE }, tag: { [PRO_MAX_2]: ['big'] } }), found());
  assert.equal(cat.some((d) => d.udid === DUO), false);
  assert.equal(byId(cat, 'ci-phone').udid, SE);
  assert.equal(cat.some((d) => d.id === SE), false);
  assert.deepEqual(resolve(cat, 'tag:big').map((d) => d.id), [PRO_MAX_2]);
  assert.deepEqual(resolve(cat, SE).map((d) => d.id), ['ci-phone']);
});

test('inventory overrides: two devices cannot share an id', () => {
  assert.throws(() => buildCatalog(inv({ pin: { [DUO]: SE } }), found()), /two devices have the id/);
});

test('an old-style inventory with its own device list stays the allow-list and keeps its ids, now with class and state', () => {
  const old = inv({ devices: [{ id: 'sim', platform: 'ios', type: 'sim', udid: SE }, { id: 'phone', platform: 'ios', type: 'physical', udid: 'NOT-ATTACHED' }] });
  const cat = buildCatalog(old, found());
  assert.deepEqual(cat.map((d) => d.id), ['sim', 'phone']);
  assert.deepEqual([byId(cat, 'sim').class, byId(cat, 'sim').state], ['ios:iphone', 'shutdown']);
  assert.deepEqual(resolve(cat, 'ios:iphone').map((d) => d.id), ['sim']);
});

// Intent (audit DIBS-130, cli-14): a Mac whose name ends in a bracketed number, as macOS renames one, is not a cabled phone.
test('iOS: a Mac renamed with a number is not listed, and a phone with one in its name is', () => {
  const text = [
    '== Devices ==',
    'Studio Mac (2) (11111111-2222-3333-4444-555555555555)',
    'Spare iPhone (2) (26.5) (00008110-0000000000000001)',
  ].join('\n');
  assert.deepEqual(parseXctrace(text).map((d) => [d.name, d.runtime]), [['Spare iPhone (2)', '26.5']]);
});

// Intent (audit DIBS-130, cli-15): an AVD takes its class from the folder its .ini names, else from the one beside it.
test('Android: a moved AVD is classed from the folder its .ini names, a stale path falls back to the default folder', () => {
  const config = fixture('avd/Pixel_10.config.ini');
  const files: Record<string, string> = {
    '/avd/Moved.ini': 'avd.ini.encoding=UTF-8\npath=/elsewhere/old-name.avd\n',
    '/elsewhere/old-name.avd/config.ini': config,
    '/avd/Stale.ini': 'path=/gone/Stale.avd\n',
    '/avd/Stale.avd/config.ini': config,
  };
  const r = discover(new Set(['android']), io({ emulatorOut: 'Moved\nStale\n', readFile: (p) => files[p] ?? null }), false);
  assert.deepEqual(r.devices.map((d) => [d.id, d.class]), [['Moved', 'android:phone'], ['Stale', 'android:phone']]);
});

// Intent (audit DIBS-130, docs-14): the commented `devices:` block of the example does not list what the file excludes.
test('the devices block of inventory.example.yaml, uncommented, offers every entry it lists', () => {
  const example = readFileSync(fileURLToPath(new URL('../inventory.example.yaml', import.meta.url)), 'utf8');
  const listed = validateInventory(parse(example.replace(/^# (?=devices:| {2}- )/gm, '')));
  assert.equal(listed.listed, true);
  assert.deepEqual(buildCatalog(listed, []).map((d) => d.id), listed.devices.map((d) => d.id));
});
