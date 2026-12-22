#!/usr/bin/env -S node --disable-warning=ExperimentalWarning
import { parseArgs } from 'node:util';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { existsSync } from 'node:fs';
import { setTimeout as sleep } from 'node:timers/promises';
import { loadInventory, type Inventory } from './inventory.ts';
import { buildCatalog, deviceSelectors, isClassSelector, isGroupSelector, platformsOf } from './catalog.ts';
import { discover, realIo } from './discover.ts';
import { probeDeadline, type Platform } from './devices.ts';
import { bootedSims, listeningPorts } from './devices.ts';
import { EXIT, MachineError } from './errors.ts';
import { adopt, devices, give, list, openRegistry, prune, realDeps, take, takeWaiting } from './registry.ts';
import { resolveOwner } from './owner.ts';
import { doctor } from './doctor.ts';
import { envSh, ownerEnv } from './env.ts';
import { disk, runInPool, slots } from './pools.ts';
import { skill } from './skill.ts';

const USAGE = `dibs — leases and pools of this machine

  dibs take <device|class|port|port+N>... [owner] [--note <text>] [--wait <sec>]
  dibs give [<resource>...] [owner] [--force]
  dibs adopt <device> [owner]  lease a simulator or emulator that is booted without a lease
  dibs env [owner] [--format json|sh]   the devices and ports one owner holds
  dibs run --pool <name> [--timeout <sec>] [owner] -- <command>...
  dibs list
  dibs devices                 discovered devices, each with class, boot state, serial and its lease or null
  dibs doctor [--fix]          sweep dead owners; flag old run and human leases and devices booted without a lease
  dibs prune
  dibs disk [--path <dir>]
  dibs skill install|remove [--dry-run]   write or delete the agent skill in ~/.agents/skills/dibs and ~/.claude/skills/dibs

owner is --run <id>, --checkout <path> or --human. With none, the owner is the root of the git worktree you are in,
and outside git the process that called dibs (pid plus start time). A human needs --human.
A device is named by id, udid, avd name or serial; a class is ios:iphone, ios:iphone@27 (runtime major), ios:ipad,
android:phone or android:tablet; tag:<name> uses a tag of inventory.yaml. A class takes the first free device: your own
lease, then one dibs booted, then a shut-down one, newest runtime first. dibs never creates, clones or erases a device.
Output is JSON on stdout. A resource a|b takes the first free of a and b; busy when none is. port+N is the port N above
the port taken in the same call. Leases never wait unless you pass --wait; pools wait up to --timeout (default 1800 s).
A lease of a dead process or a removed worktree is dropped on the next take, list or doctor.
Exit: 0 ok, 1 usage or error, 2 busy, 3 not a known device or a class with no match, 4 not owner, 5 pool timeout, 6 booted without a lease,
7 no free port, 8 probe failed (simctl, adb or lsof missing, slow or broken), 9 give of an id that holds no lease,
10 doctor has findings, 11 registry stayed locked, 12 adopt of a device that is not booted.
\`run\` otherwise exits with the command's code.
A skill folder that differs from the shipped one is moved to $DIBS_HOME/skill-backups first.
Home: $DIBS_HOME, else $MACHINE_HOME, else ~/.machine (leases.db, inventory.yaml, optional).`;

const num = (v: string, flag: string): number => {
  const n = Number(v);
  if (!Number.isFinite(n) || n < 0) throw new Error(`${flag} must be seconds >= 0`);
  return n;
};

async function main(argv: string[]): Promise<number> {
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      run: { type: 'string' },
      checkout: { type: 'string' },
      human: { type: 'boolean', default: false },
      note: { type: 'string' },
      pool: { type: 'string' },
      timeout: { type: 'string', default: '1800' },
      wait: { type: 'string' },
      format: { type: 'string', default: 'json' },
      path: { type: 'string' },
      force: { type: 'boolean', default: false },
      'dry-run': { type: 'boolean', default: false },
      fix: { type: 'boolean', default: false },
      help: { type: 'boolean', short: 'h', default: false },
    },
  });
  const [cmd, ...rest] = positionals;
  if (values.help || !cmd) {
    console.log(USAGE);
    return values.help ? 0 : 1;
  }
  // Resolved on demand: reading commands must not fail for lack of an owner.
  const owner = () => resolveOwner(values, process.cwd());

  const home = process.env.DIBS_HOME ?? process.env.MACHINE_HOME ?? join(homedir(), '.machine');
  const inventory = () => loadInventory(join(home, 'inventory.yaml'));
  // The inventory with its device list filled by discovery. Discovery runs only when the answer needs it: not for
  // `port`, not for a listed (old-style) inventory unless a selector is a class or a tag, and a class-only call
  // neither lists cabled devices nor tolerates a missing tool (exit 8, not "no device matches").
  const warnings: string[] = [];
  const withDevices = (selectors: string[] | null): Inventory => {
    const inv = inventory();
    const named = selectors && deviceSelectors(selectors);
    if (named && named.length === 0) return inv;
    if (inv.listed && !(named ?? []).some((s) => s.split('|').some(isGroupSelector))) return inv;
    const classOnly = !!named && named.every(isClassSelector);
    const platforms: Set<Platform> = named ? platformsOf(named) : new Set(['ios', 'android']);
    const found = discover(platforms, realIo(probeDeadline()), !classOnly, !classOnly);
    warnings.push(...found.warnings);
    return { ...inv, devices: buildCatalog(inv, found.devices) };
  };

  const out = (v: unknown) => console.log(JSON.stringify(v, null, 2));
  const deps = realDeps(bootedSims, listeningPorts);

  if (cmd === 'disk') {
    out(disk(inventory(), values.path ?? homedir()));
    return 0;
  }

  if (cmd === 'skill') {
    const [verb, ...extra] = rest;
    if ((verb !== 'install' && verb !== 'remove') || extra.length) throw new Error('skill needs install or remove');
    out({ dry_run: values['dry-run'], skill: skill(verb, { dryRun: values['dry-run'], backups: join(home, 'skill-backups') }) });
    return 0;
  }

  const db = openRegistry(home);
  try {
    switch (cmd) {
      case 'take': {
        const inv = withDevices(rest);
        const o = owner();
        const attempt = () => take(db, inv, o, rest, values.note ?? null, deps);
        const wait = values.wait === undefined ? 0 : num(values.wait, '--wait');
        out({ leases: await takeWaiting(attempt, wait, (ms) => sleep(ms).then(() => undefined)) });
        return 0;
      }
      case 'give': {
        const explicit = values.run || values.checkout || values.human;
        out({ leases: give(db, values.force && !explicit ? null : owner(), rest, values.force) });
        return 0;
      }
      case 'adopt': {
        if (rest.length !== 1) throw new Error('adopt needs one device');
        out({ leases: [adopt(db, withDevices(rest), owner(), rest[0]!, deps)] });
        return 0;
      }
      case 'env': {
        if (values.format !== 'json' && values.format !== 'sh') throw new Error('--format must be json or sh');
        const e = ownerEnv(db, withDevices(null), owner());
        if (values.format === 'sh') console.log(envSh(e));
        else out(e);
        return 0;
      }
      case 'run': {
        if (!values.pool) throw new Error('run needs --pool <name>');
        return await runInPool(db, inventory(), values.pool, owner(), rest, num(values.timeout, '--timeout'));
      }
      case 'list':
        out({ leases: list(db, deps), pools: slots(db) });
        return 0;
      case 'devices':
        {
          const inv = inventory();
          const found = discover(new Set<Platform>(['ios', 'android']), realIo(probeDeadline()), true);
          out({ devices: devices(db, { ...inv, devices: buildCatalog(inv, found.devices) }, deps), warnings: found.warnings });
        }
        return 0;
      case 'doctor': {
        // A discovery probe that fails is a finding, as a failing booted probe is.
        let inv: Inventory;
        let discovery: MachineError | null = null;
        try {
          inv = withDevices(null);
        } catch (e) {
          if (!(e instanceof MachineError) || e.code !== 'probe-failed') throw e;
          inv = { ...inventory(), devices: [] };
          discovery = e;
        }
        const report = doctor(db, inv, deps, values.fix);
        if (discovery) report.findings.push({ kind: 'probe-failed', message: discovery.message, detail: discovery.detail });
        out(report);
        return report.findings.length ? EXIT['doctor-findings'] : 0;
      }
      case 'prune':
        out({ leases: prune(db, deps) });
        return 0;
      default:
        console.error(USAGE);
        return 1;
    }
  } catch (e) {
    // A device may be missing only because its platform's tool is not installed: say so instead of "not found".
    if (e instanceof MachineError && e.code === 'unknown-resource' && warnings.length) e.message += ` (${warnings.join('; ')})`;
    throw e;
  } finally {
    db.close();
  }
}

try {
  process.exitCode = await main(process.argv.slice(2));
} catch (e) {
  const err = e as Error;
  console.error(JSON.stringify({ error: err instanceof MachineError ? err.code : 'error', message: err.message, detail: (err as MachineError).detail }));
  process.exitCode = err instanceof MachineError ? EXIT[err.code] : 1;
}
