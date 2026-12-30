// A machine for the tests of saved emulator states: two AVDs and stateful stand-in tools (stubLifecycle), so no test boots a real emulator.
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fixture } from './machine.ts';
import { cli, expectExit, json, scratch, stubLifecycle } from './helpers.ts';

export const PLAIN = '-no-snapshot-save -no-window -gpu swiftshader_indirect';
export const RESTORE = `${PLAIN} -snapshot dibs_headless -force-snapshot-load`;

export function machine(limits = '') {
  const home = scratch();
  writeFileSync(join(home, 'inventory.yaml'), `limits: {memory_budget_gb: 18${limits}}\n`);
  for (const n of ['Pixel_10', 'Medium_Tablet']) {
    mkdirSync(join(home, 'avd', `${n}.avd`), { recursive: true });
    writeFileSync(join(home, 'avd', `${n}.avd`, 'config.ini'), fixture(`avd/${n}.config.ini`));
  }
  const tools = stubLifecycle({
    simctl: JSON.parse(fixture('simctl-list.json')),
    capabilities: JSON.parse(fixture('capabilities.json')),
    xctrace: fixture('xctrace-devices.txt'),
    avds: ['Pixel_10', 'Medium_Tablet'],
  });
  const env = { ...tools.env, ANDROID_AVD_HOME: join(home, 'avd') };
  const dibs = (...args: string[]) => cli(home, args, { env });
  const starts = () => tools.callLog().split('\n').filter((l) => l.startsWith('emulator -avd')).map((l) => l.replace(/^emulator -avd (\S+) -port \d+ /, '$1 '));
  const state = (avd: string, name = 'dibs_headless') => join(home, 'avd', `${avd}.avd`, 'snapshots', name, 'snapshot.pb');
  const leases = async () => json(await dibs('list')).leases.map((l: { resource: string }) => l.resource);
  return { home, tools, env, dibs, starts, state, leases };
}

// A machine where owner a has saved Pixel_10 without a window and given it back, running or shut down.
export async function saved(give: string[] = [], limits = '') {
  const m = machine(limits);
  expectExit(await m.dibs('take', 'Pixel_10', '--boot', '--headless', '--run', 'a'), 0);
  expectExit(await m.dibs('save', 'Pixel_10', '--run', 'a'), 0);
  expectExit(await m.dibs('give', '--run', 'a', ...give), 0);
  return m;
}
