import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { validateInventory } from '../src/inventory.ts';
import { MachineError, openRegistry, type Deps } from '../src/registry.ts';

export const cliPath = fileURLToPath(new URL('../src/cli.ts', import.meta.url));

export const inv = validateInventory({
  ports: { from: 19000, to: 19002 },
  disk: { dispatch_min_gb: 40, run_min_gb: 15 },
  devices: [
    { id: 'factory-iPhone-16', platform: 'ios', type: 'sim', udid: 'UDID-1' },
    { id: 'pixel-emu', platform: 'android', type: 'sim', avd: 'factory_pixel' },
    { id: 'pixel-emu-2', platform: 'android', type: 'sim', avd: 'factory_pixel_2' },
    { id: 'iphone-real', platform: 'ios', type: 'physical', udid: 'UDID-REAL' },
  ],
});

// Sweeping deps that never find an owner dead, for tests that only list.
export const alive = { pathExists: () => true, processStart: () => 'Mon Jan 1 00:00:00 2026' };

// Every path of the tests goes through a scratch folder: never the real ~/.machine.
export const scratch = (name = 'dibs ') => mkdtempSync(join(tmpdir(), name));

export function setup(over: Partial<Deps> = {}) {
  const home = scratch();
  const deps: Deps = { booted: () => new Set(), listening: () => new Set(), ...alive, now: () => '2026-11-16T00:00:00Z', ...over };
  return { home, db: openRegistry(home), deps };
}

export const code = (fn: () => unknown) => {
  try {
    fn();
  } catch (e) {
    if (e instanceof MachineError) return e.code;
    throw e;
  }
  return 'ok';
};

export const INVENTORY_YAML = `ports: {from: 19000, to: 19999}
disk: {dispatch_min_gb: 40, run_min_gb: 15}
devices:
  - {id: phone, platform: ios, type: physical, udid: PHONE-UDID}
  - {id: sim, platform: ios, type: sim, udid: SIM-UDID}
  - {id: emu, platform: android, type: sim, avd: avd_one}
`;

export function cliHome(yaml = INVENTORY_YAML) {
  const home = scratch();
  writeFileSync(join(home, 'inventory.yaml'), yaml);
  return home;
}

export type Run = { code: number; stdout: string; stderr: string };

export function cli(home: string, args: string[], opts: { env?: Record<string, string>; cwd?: string } = {}): Promise<Run> {
  return new Promise((resolve) => {
    const base = { ...process.env, DIBS_HOME: home, MACHINE_HOME: home, MACHINE_POOLS_HELD: '' };
    const p = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', cliPath, ...args], {
      env: { ...base, ...opts.env },
      cwd: opts.cwd ?? tmpdir(),
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    p.stdout.on('data', (d) => (stdout += d));
    p.stderr.on('data', (d) => (stderr += d));
    p.on('exit', (c) => resolve({ code: c ?? -1, stdout, stderr }));
  });
}

export const json = (r: Run) => JSON.parse(r.stdout);
export const errorJson = (r: Run) => JSON.parse(r.stderr.trim().split('\n').pop()!);

// A folder of stand-in `xcrun` and `adb` scripts, so no test reaches a real simulator or emulator. PATH holds only this
// folder plus the system tools (ps, git, lsof, sh).
export function stubTools(o: { iosBooted?: string[]; androidBooted?: Record<string, string>; adb?: boolean; xcrun?: boolean }) {
  const bin = scratch('dibs bin ');
  if (o.xcrun !== false) {
    const devices = (o.iosBooted ?? []).map((u) => ({ udid: u, state: 'Booted' }));
    writeFileSync(join(bin, 'xcrun'), `#!/bin/sh\ncat <<'EOF'\n${JSON.stringify({ devices: { 'iOS 18': devices } })}\nEOF\n`);
    chmodSync(join(bin, 'xcrun'), 0o755);
  }
  if (o.adb !== false) {
    const emus = o.androidBooted ?? {};
    const lines = Object.keys(emus).map((s) => `${s}\tdevice`).join('\n');
    const cases = Object.entries(emus).map(([s, avd]) => `  *"${s}"*) echo ${avd} ;;`).join('\n');
    writeFileSync(
      join(bin, 'adb'),
      `#!/bin/sh\nif [ "$1" = devices ]; then printf 'List of devices attached\\n${lines}\\n'; exit 0; fi\ncase "$*" in\n${cases}\nesac\n`,
    );
    chmodSync(join(bin, 'adb'), 0o755);
  }
  // No listening port on the stand-in machine: a real listener on 19000 must not change a test's answer.
  writeFileSync(join(bin, 'lsof'), '#!/bin/sh\nexit 1\n');
  chmodSync(join(bin, 'lsof'), 0o755);
  return { bin, env: { PATH: `${bin}:/usr/bin:/bin:/usr/sbin:/sbin` } };
}

export function expectExit(r: Run, want: number) {
  assert.equal(r.code, want, `exit ${r.code}, stdout: ${r.stdout}, stderr: ${r.stderr}`);
}
