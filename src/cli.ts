#!/usr/bin/env -S node --disable-warning=ExperimentalWarning
import { parseArgs } from 'node:util';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { existsSync } from 'node:fs';
import { loadInventory } from './inventory.ts';
import { bootedSims, listeningPorts } from './devices.ts';
import { MachineError, devices, give, list, openRegistry, prune, realDeps, take, type Owner } from './registry.ts';
import { disk, runInPool, slots } from './pools.ts';

const USAGE = `dibs — leases and pools of this machine

  dibs take <resource|port>... [--run <id> | --checkout <path>] [--note <text>]
  dibs give [<resource>...] [--run <id> | --checkout <path>] [--force]
  dibs run --pool <name> [--timeout <sec>] [--run <id> | --checkout <path>] -- <command>...
  dibs list
  dibs devices                 inventory devices, each with its lease or null
  dibs prune
  dibs disk [--path <dir>]

No --run / --checkout means the owner is the human. Output is JSON on stdout.
A resource a|b takes the first free of a and b; busy when none is.
Leases never wait; pools wait up to --timeout (default 1800 s).
Exit: 0 ok, 1 usage or error, 2 busy, 3 not in inventory / booted without lease / no free port,
4 not owner, 5 pool timeout. \`run\` otherwise exits with the command's code.
Home: $DIBS_HOME, else $MACHINE_HOME, else ~/.machine (leases.db, inventory.yaml).`;

const EXIT: Record<MachineError['code'], number> = {
  busy: 2,
  'unknown-resource': 3,
  'booted-without-lease': 3,
  'no-free-port': 3,
  'not-owner': 4,
  'pool-timeout': 5,
};

async function main(argv: string[]): Promise<number> {
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      run: { type: 'string' },
      checkout: { type: 'string' },
      note: { type: 'string' },
      pool: { type: 'string' },
      timeout: { type: 'string', default: '1800' },
      path: { type: 'string' },
      force: { type: 'boolean', default: false },
      help: { type: 'boolean', short: 'h', default: false },
    },
  });
  const [cmd, ...rest] = positionals;
  if (values.help || !cmd) {
    console.log(USAGE);
    return values.help ? 0 : 1;
  }
  if (values.run && values.checkout) throw new Error('use one of --run or --checkout');
  const owner: Owner = values.run
    ? { type: 'run', id: values.run }
    : values.checkout
      ? { type: 'checkout', id: resolve(values.checkout) }
      : { type: 'human', id: 'human' };

  const home = process.env.DIBS_HOME ?? process.env.MACHINE_HOME ?? join(homedir(), '.machine');
  const inventory = () => loadInventory(join(home, 'inventory.yaml'));
  const out = (v: unknown) => console.log(JSON.stringify(v, null, 2));

  if (cmd === 'disk') {
    out(disk(inventory(), values.path ?? homedir()));
    return 0;
  }

  const db = openRegistry(home);
  try {
    switch (cmd) {
      case 'take':
        out({ leases: take(db, inventory(), owner, rest, values.note ?? null, realDeps(bootedSims, listeningPorts)) });
        return 0;
      case 'give':
        out({ leases: give(db, values.run || values.checkout || !values.force ? owner : null, rest, values.force) });
        return 0;
      case 'run': {
        if (!values.pool) throw new Error('run needs --pool <name>');
        const timeout = Number(values.timeout);
        if (!Number.isFinite(timeout) || timeout < 0) throw new Error('--timeout must be seconds >= 0');
        return await runInPool(db, inventory(), values.pool, owner, rest, timeout);
      }
      case 'list':
        out({ leases: list(db, existsSync), pools: slots(db) });
        return 0;
      case 'devices':
        out({ devices: devices(db, inventory(), existsSync) });
        return 0;
      case 'prune':
        out({ leases: prune(db, existsSync) });
        return 0;
      default:
        console.error(USAGE);
        return 1;
    }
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
