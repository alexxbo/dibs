import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import type { Device } from './inventory.ts';
import { MachineError } from './errors.ts';
import { run, runningEmulators, type Platform } from './devices.ts';

// Discovery only reads: it never creates, clones, boots or erases a device.
export type Discovered = { devices: Device[]; warnings: string[] };

type SimType = { identifier: string; name?: string; productFamily?: string; bundlePath?: string };
type SimRuntime = { identifier?: string; version?: string; isAvailable?: boolean };
type SimDevice = { udid: string; name: string; state: string; isAvailable?: boolean; deviceTypeIdentifier?: string };
export type SimctlCatalog = { devicetypes?: SimType[]; runtimes?: SimRuntime[]; devices?: Record<string, SimDevice[]> };
type Capabilities = { capabilities?: { displays?: { displayType?: unknown }[] } } | null;

const versionOf = (v: unknown): number[] | null =>
  typeof v === 'string' && /^\d+(\.\d+){1,2}$/.test(v) ? v.split('.').map(Number) : null;

// A regular phone has exactly one integrated display. Unknown metadata is not a phone: an iPhone Duo has two.
function regularPhone(caps: Capabilities): boolean {
  const displays = caps?.capabilities?.displays;
  return (
    Array.isArray(displays) &&
    displays.every((d) => typeof d?.displayType === 'string' && d.displayType.length > 0) &&
    displays.filter((d) => d.displayType === 'integrated').length === 1
  );
}

const simState = (s: string): Device['state'] => (s === 'Booted' ? 'booted' : s === 'Shutdown' ? 'shutdown' : 'transitional');

// iOS simulators of `xcrun simctl list -j`, newest runtime first, then by name. `capabilities` reads the
// capabilities.plist of one device type; it is called only for the iPhone types that have a simulator.
export function parseSimctl(catalog: SimctlCatalog, capabilities: (type: SimType) => Capabilities): Device[] {
  const types = new Map((catalog.devicetypes ?? []).map((t) => [t.identifier, t]));
  const phone = new Map<string, boolean>();
  const isPhone = (t: SimType) => {
    if (!phone.has(t.identifier)) phone.set(t.identifier, regularPhone(capabilities(t)));
    return phone.get(t.identifier)!;
  };
  const runtimes = (catalog.runtimes ?? [])
    .filter((r) => r.isAvailable === true && r.identifier?.includes('.iOS-') && versionOf(r.version))
    .sort((a, b) => {
      const [x, y] = [versionOf(b.version)!, versionOf(a.version)!];
      return x[0]! - y[0]! || x[1]! - y[1]! || (x[2] ?? 0) - (y[2] ?? 0);
    });
  const out: Device[] = [];
  for (const r of runtimes) {
    const sims = (catalog.devices?.[r.identifier!] ?? [])
      .filter((d) => d.isAvailable === true)
      .sort((a, b) => a.name.localeCompare(b.name) || a.udid.localeCompare(b.udid));
    for (const d of sims) {
      const t = d.deviceTypeIdentifier ? types.get(d.deviceTypeIdentifier) : undefined;
      const cls = t?.productFamily === 'iPad' ? 'ios:ipad' : t?.productFamily === 'iPhone' && isPhone(t) ? 'ios:iphone' : null;
      out.push({ id: d.udid, platform: 'ios', type: 'sim', udid: d.udid, name: d.name, class: cls, runtime: r.version!, state: simState(d.state) });
    }
  }
  return out;
}

// `xcrun xctrace list devices`: the online section holds the Mac itself and cabled devices as `name (version) (udid)`.
// A version has a dot: macOS renames a Mac to `name (2)`, and its line then has two groups too.
export function parseXctrace(text: string): Device[] {
  const out: Device[] = [];
  let online = false;
  for (const line of text.split('\n')) {
    if (line.startsWith('== ')) online = line.trim() === '== Devices ==';
    const m = online ? /^(.+) \((\d+(?:\.\d+)+)\) \(([0-9A-Fa-f-]+)\)$/.exec(line.trim()) : null;
    if (!m) continue;
    const cls = /^iPhone/.test(m[1]!) ? 'ios:iphone' : /^iPad/.test(m[1]!) ? 'ios:ipad' : null;
    out.push({ id: m[3]!, platform: 'ios', type: 'physical', udid: m[3]!, name: m[1]!, class: cls, runtime: m[2]!, state: 'booted' });
  }
  return out;
}

const configNumber = (text: string, key: string): number =>
  Number(new RegExp(`^\\s*${key.replaceAll('.', '\\.')}\\s*=\\s*(\\S+)`, 'm').exec(text)?.[1]);

// Android's large-screen threshold: a smallest width under 600 dp is a phone.
const PHONE_MAX_DP = 600;
export const smallestWidthDp = (width: number, height: number, density: number): number | null =>
  [width, height, density].every((v) => Number.isFinite(v) && v > 0) ? (Math.min(width, height) * 160) / density : null;
const androidClass = (sw: number | null) => (sw === null ? null : sw < PHONE_MAX_DP ? 'android:phone' : 'android:tablet');

// An AVD from its config.ini text; an unreadable screen leaves the class null (neither phone nor tablet).
export function parseAvdConfig(name: string, config: string | null): Pick<Device, 'class' | 'name' | 'runtime'> {
  if (config === null) return { class: null, name };
  const sw = smallestWidthDp(...(['hw.lcd.width', 'hw.lcd.height', 'hw.lcd.density'].map((k) => configNumber(config, k)) as [number, number, number]));
  const api = /^\s*image\.sysdir\.1\s*=.*android-(\d+)/m.exec(config)?.[1];
  const display = /^\s*avd\.ini\.displayname\s*=\s*(.+)$/m.exec(config)?.[1]?.trim();
  return { class: androidClass(sw), name: display || name, ...(api && { runtime: api }) };
}

// `<avd>.ini` names the AVD's folder, which need not be beside it. A moved AVD home leaves that path stale, and the
// emulator still starts from the folder beside the .ini.
export function avdDir(avdHome: string, avd: string, readFile: Io['readFile']): string {
  const named = /^path=(.+)$/m.exec(readFile(join(avdHome, `${avd}.ini`)) ?? '')?.[1]?.trim();
  return named && readFile(join(named, 'config.ini')) !== null ? named : join(avdHome, `${avd}.avd`);
}

export function androidSdk(env: NodeJS.ProcessEnv = process.env): string {
  return env.ANDROID_HOME || env.ANDROID_SDK_ROOT || join(homedir(), 'Library/Android/sdk');
}

export type Io = {
  tool: (tool: string, cmd: string, args: string[], limitMs?: number) => string;
  readFile: (path: string) => string | null;
  avdHome: string;
  emulatorBin: string;
  running: () => Map<string, string>;
};

export const readText = (p: string): string | null => {
  try {
    return readFileSync(p, 'utf8');
  } catch {
    return null;
  }
};

export function realIo(deadline?: number, env: NodeJS.ProcessEnv = process.env): Io {
  const bin = join(androidSdk(env), 'emulator/emulator');
  return {
    tool: (tool, cmd, args, limitMs = 10_000) => run(tool, cmd, args, [0], limitMs, deadline),
    readFile: readText,
    avdHome: env.ANDROID_AVD_HOME || join(homedir(), '.android/avd'),
    emulatorBin: existsSync(bin) ? bin : 'emulator',
    running: () => runningEmulators(deadline),
  };
}

type Opts = { tolerateMissing: boolean; cabled: boolean };

function discoverIos(io: Io, warnings: string[], o: Opts): Device[] {
  let catalog: SimctlCatalog;
  try {
    catalog = JSON.parse(io.tool('simctl', 'xcrun', ['simctl', 'list', '-j']));
  } catch (e) {
    if (e instanceof MachineError) throw e;
    throw new MachineError('probe-failed', 'simctl probe failed: unreadable JSON', { tool: 'simctl', kind: 'failed' });
  }
  const sims = parseSimctl(catalog, (t) => {
    if (typeof t.bundlePath !== 'string') return null;
    try {
      return JSON.parse(io.tool('plutil', 'plutil', ['-convert', 'json', '-o', '-', join(t.bundlePath, 'Contents/Resources/capabilities.plist')]));
    } catch {
      return null; // corrupt or missing metadata makes this type unsuitable; other phone types stay
    }
  });
  if (!o.cabled) return sims;
  let cabled: Device[] = [];
  try {
    // A short limit of its own: a slow xctrace must not use up the time the Android probes after it need.
    cabled = parseXctrace(io.tool('xctrace', 'xcrun', ['xctrace', 'list', 'devices'], XCTRACE_LIMIT_MS));
  } catch (e) {
    if (!(e instanceof MachineError)) throw e;
    warnings.push(`cabled iOS devices not listed: ${e.message}`);
  }
  return [...sims, ...cabled];
}

const physicalAndroid = (io: Io, serial: string): Device => {
  const get = (...args: string[]) => {
    try {
      return io.tool('adb', 'adb', ['-s', serial, 'shell', ...args]).trim();
    } catch (e) {
      if (e instanceof MachineError) return '';
      throw e;
    }
  };
  const size = /(\d+)x(\d+)/.exec(get('wm', 'size').split('\n').pop() ?? '');
  const density = /(\d+)/.exec(get('wm', 'density').split('\n').pop() ?? '');
  const sw = size && density ? smallestWidthDp(Number(size[1]), Number(size[2]), Number(density[1])) : null;
  return { id: serial, platform: 'android', type: 'physical', serial, name: get('getprop', 'ro.product.model') || serial, class: androidClass(sw), state: 'booted' };
};

const XCTRACE_LIMIT_MS = 4000;

function discoverAndroid(io: Io, warnings: string[], o: Opts): Device[] {
  // adb answers the boot state, so a missing adb fails the platform even though `emulator -list-avds` works.
  const running = io.running();
  let listed = '';
  try {
    listed = io.tool('emulator', io.emulatorBin, ['-list-avds']);
  } catch (e) {
    // platform-tools alone (adb, no emulator) is a normal setup for cabled phones.
    if (!(e instanceof MachineError) || !o.tolerateMissing || (e.detail as { kind?: string } | undefined)?.kind !== 'missing') throw e;
    warnings.push(`AVDs not listed: ${e.message}`);
  }
  const names = listed.split('\n').map((l) => l.trim()).filter((l) => /^[\w.-]+$/.test(l));
  const avds: Device[] = names.map((name) => {
    const serial = running.get(name);
    const info = parseAvdConfig(name, io.readFile(join(avdDir(io.avdHome, name, io.readFile), 'config.ini')));
    return { id: name, platform: 'android', type: 'sim', avd: name, ...info, state: serial ? 'booted' : 'shutdown', ...(serial && { serial }) };
  });
  const cabled: Device[] = [];
  const serials = new Set<string>();
  for (const line of o.cabled ? io.tool('adb', 'adb', ['devices']).split('\n') : []) {
    const [serial, state] = line.split('\t');
    if (!serial || !state || serial.startsWith('emulator-')) continue;
    if (state.trim() !== 'device') warnings.push(`android device ${serial} is ${state.trim()}, not listed`);
    else if (serials.has(serial)) warnings.push(`android serial ${serial} is reported by more than one device: adb cannot tell them apart, listed once`);
    else {
      serials.add(serial);
      cabled.push(physicalAndroid(io, serial));
    }
  }
  return [...avds, ...cabled];
}

// A platform whose tool is not installed is left out with a warning when `tolerateMissing`: a Mac without the Android
// tools still lists iOS devices. Any other probe failure is an error, as everywhere else.
export function discover(platforms: Set<Platform>, io: Io, tolerateMissing: boolean, cabled = true): Discovered {
  const warnings: string[] = [];
  const devices: Device[] = [];
  for (const [platform, find] of [['ios', discoverIos], ['android', discoverAndroid]] as const) {
    if (!platforms.has(platform)) continue;
    try {
      devices.push(...find(io, warnings, { tolerateMissing, cabled }));
    } catch (e) {
      const d = (e as MachineError).detail as { kind?: string } | undefined;
      if (!tolerateMissing || !(e instanceof MachineError) || d?.kind !== 'missing') throw e;
      warnings.push(`${platform} not listed: ${e.message}`);
    }
  }
  return { devices, warnings };
}

export type Each = Discovered & { failed: MachineError[] };

// An iOS device is named by its udid: a UUID for a simulator, 8 and 16 hex digits for a cabled one.
const UDID = /^([0-9a-f]{8}-([0-9a-f]{4}-){3}[0-9a-f]{12}|[0-9a-f]{8}-[0-9a-f]{16})$/i;

// The platform to ask first, so that a call by id need not ask the other one at all. `keys`: the ids, pins already resolved.
export const firstPlatforms = (keys: string[]): Platform[] => (keys.every((k) => UDID.test(k)) ? ['ios', 'android'] : ['android', 'ios']);

// Each platform by itself: the tools of one a call does not use must not decide whether it works. A platform that fails is left
// out with a warning, and its error is returned, for the caller to raise when the others did not answer everything it asked.
// `enough`: stops before the next platform.
export function discoverEach(platforms: Platform[], io: () => Io, tolerateMissing: boolean, cabled: boolean, enough: (found: Device[]) => boolean): Each {
  const out: Each = { devices: [], warnings: [], failed: [] };
  for (const platform of platforms) {
    try {
      const found = discover(new Set([platform]), io(), tolerateMissing, cabled);
      out.devices.push(...found.devices);
      out.warnings.push(...found.warnings);
    } catch (e) {
      if (!(e instanceof MachineError) || e.code !== 'probe-failed') throw e;
      out.failed.push(e);
      out.warnings.push(`${platform} not listed: ${e.message}`);
      continue;
    }
    if (enough(out.devices)) break;
  }
  // iOS first whichever was asked first: a tag takes the first free device in this order.
  out.devices.sort((a, b) => Number(a.platform === 'android') - Number(b.platform === 'android'));
  return out;
}
