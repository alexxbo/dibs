// A machine of its own for each test that boots devices: a scratch home with two AVDs, the recorded simulators of a real Mac, and stand-in
// tools that keep state (stubLifecycle).
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { openRegistry } from '../src/registry.ts';
import { cli, expectExit, isRunning, json, scratch, stubLifecycle, until } from './helpers.ts';

export const fixture = (name: string) => readFileSync(fileURLToPath(new URL(`./fixtures/${name}`, import.meta.url)), 'utf8');
export const SE = '7DFC7024-088F-46B6-80D2-15216D206FA6';
export const PRO_MAX = '0F2816C9-13A9-4464-8CA0-C37A1E18013B';

// The default memory budget is half of the machine's memory, which is 3.5 GB on a 7 GB CI runner and would refuse the
// boots these tests expect; every machine here gets a fixed budget unless the test sets its own.
const BUDGET = 'memory_budget_gb: 18';
export function withBudget(inventory: string): string {
  if (/memory_budget_gb/.test(inventory)) return inventory;
  return /^limits: \{/m.test(inventory) ? inventory.replace(/^limits: \{/m, `limits: {${BUDGET}, `) : `${inventory}limits: {${BUDGET}}\n`;
}

export function machine(inventory = '', o: { aqua?: boolean; runtimes?: unknown; simctl?: (s: any) => void } = {}) {
  const home = scratch();
  writeFileSync(join(home, 'inventory.yaml'), withBudget(inventory));
  for (const n of ['Pixel_10', 'Medium_Tablet']) {
    mkdirSync(join(home, 'avd', `${n}.avd`), { recursive: true });
    writeFileSync(join(home, 'avd', `${n}.avd`, 'config.ini'), fixture(`avd/${n}.config.ini`));
  }
  const simctl = JSON.parse(fixture('simctl-list.json'));
  o.simctl?.(simctl);
  const tools = stubLifecycle({
    simctl,
    capabilities: JSON.parse(fixture('capabilities.json')),
    xctrace: fixture('xctrace-devices.txt'),
    avds: ['Pixel_10', 'Medium_Tablet'],
    aqua: o.aqua,
    runtimes: o.runtimes,
  });
  const env = { ...tools.env, ANDROID_AVD_HOME: join(home, 'avd') };
  const dibs = (args: string[], more: Record<string, string> = {}) => cli(home, args, { env: { ...env, ...more } });
  // The emulator processes, by their ids.
  const emulator = (serial = 'emulator-5554') => Number(readFileSync(join(tools.state, `pid-${serial}.txt`), 'utf8'));
  const crash = (pid: number) => void process.kill(pid, 'SIGKILL');
  return { home, tools, dibs, until, emulator, alive: isRunning, crash, now: Date.now };
}
// What the helpers below need of a machine: this one, or the one of controlled.ts.
export type Booting = Pick<ReturnType<typeof machine>, 'home' | 'tools' | 'dibs' | 'now'>;
export const calls = (m: Booting, re: RegExp) => m.tools.callLog().split('\n').filter((l) => re.test(l));
export const holders = async (m: Booting) => json(await m.dibs(['list'])).leases.map((l: { resource: string; owner_id: string }) => `${l.resource} ${l.owner_id}`).sort();

// The idle time is read from the registry the CLI keeps; the test moves idle_since into the past instead of waiting. A time written to
// the registry comes from the clock of the machine, which on controlled.ts is not the real one.
export const ageIdle = (m: Pick<Booting, 'home' | 'now'>, minutes: number) => {
  const db = openRegistry(m.home);
  db.prepare('UPDATE booted SET idle_since = ?').run(new Date(m.now() - minutes * 60_000).toISOString());
  db.close();
};
export const idleSince = (home: string) => {
  const db = openRegistry(home);
  const row = db.prepare('SELECT idle_since FROM booted').get() as { idle_since: string | null };
  db.close();
  return row.idle_since;
};

// For a test in which a dibs call must find the boot of an earlier one still going on. On a slow GitHub runner a dibs started later than a limit
// of 10 s, so no time limit may decide: a boot may last as long as ci.yml lets the whole job run (timeout-minutes), and the test ends it by an event.
export const LONG_BOOTS = 'limits: {boot_timeout_sec: 1800}\n';
// Someone else's emulator takes a console port. A dibs that waits there for a boot nobody makes then fails at once, not at the limit above.
export const strangerOn = (m: Booting, port: number) => {
  m.tools.set('listening.txt', `${readFileSync(join(m.tools.state, 'listening.txt'), 'utf8')}${port}\n`);
  m.tools.set('emus.json', JSON.stringify({ ...m.tools.emus(), [`emulator-${port}`]: 'Someone_Elses_AVD' }));
};

export const emulatorSteps = (m: Booting) => calls(m, /^emulator -avd|emu kill/).map((l) => (l.startsWith('emulator') ? 'start' : 'kill'));
export const leftRunning = async (m: Booting) => {
  expectExit(await m.dibs(['take', 'Pixel_10', '--boot', '--run', 'a']), 0);
  expectExit(await m.dibs(['give', '--run', 'a', '--keep-booted']), 0);
};
