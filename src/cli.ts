#!/usr/bin/env -S node --disable-warning=ExperimentalWarning
import { parseArgs } from 'node:util';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { existsSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { loadInventory, type Inventory } from './inventory.ts';
import { buildCatalog, deviceSelectors, isClassSelector, isGroupSelector, platformsOf } from './catalog.ts';
import { discover, realIo } from './discover.ts';
import { probeDeadline, type Platform } from './devices.ts';
import { bootedSims, listeningPorts } from './devices.ts';
import { EXIT, MachineError } from './errors.ts';
import { Interrupted, catchSignals, pause, signalsSeen } from './interrupt.ts';
import { RUNS_ENV, adopt, devices, dropOwn, give, giveOwn, holds, leasedSince, list, openRegistry, prune, realDeps, take, takeWaiting, tx, type BootPlan, type Lease } from './registry.ts';
import { bootDevice, endStarting, realBootIo, type BootIo, type EmulatorProcess } from './boot.ts';
import { RESTART_DUE, START_DUE, afterGive, bootRows, claimBoot, emulatorLog, endLeftRunning, reap, rowOf, shutdownRows, type BootRow } from './lifecycle.ts';
import { simulatorHygiene } from './hygiene.ts';
import { run as runTool } from './devices.ts';
import { resolveOwner } from './owner.ts';
import { doctor } from './doctor.ts';
import { envSh, envVars, ownerEnv } from './env.ts';
import { disk, runInPool, slots } from './pools.ts';
import { skill } from './skill.ts';

const USAGE = `dibs — leases and pools of this machine

  dibs take <device|class|port|port+N>... [owner] [--note <text>] [--wait <sec>] [--boot [--headless]]
  dibs give [<resource>...] [owner] [--force] [--keep-booted]
  dibs adopt <device> [owner]  lease a simulator or emulator that is booted without a lease
  dibs env [owner] [--format json|sh]   the devices and ports one owner holds
  dibs run [--take <selector>]... [--pool <name>] [--boot [--headless]] [--keep-booted] [--timeout <sec>] [owner] -- <command>...
  dibs reap                    shut down what dibs booted and nobody has held for limits.idle_minutes
  dibs list
  dibs devices                 discovered devices, each with class, boot state, serial and its lease or null
  dibs doctor [--fix] [--delete-unavailable] [--delete-stale-runtimes]
                               sweep dead owners; flag old run and human leases, devices booted without a lease,
                               unavailable simulators and unusable runtime images (deleted only with their flag)
  dibs prune
  dibs disk [--path <dir>]
  dibs skill install|remove [--dry-run]   write or delete the agent skill in ~/.agents/skills/dibs and ~/.claude/skills/dibs

owner is --run <id>, --checkout <path> or --human. With none, the owner is the root of the git worktree you are in,
and outside git the process that called dibs (pid plus start time). A human needs --human.
A device is named by id, udid, avd name or serial; a class is ios:iphone, ios:iphone@27 (runtime major), ios:ipad,
android:phone or android:tablet; tag:<name> uses a tag of inventory.yaml. A class takes the first free device: your own
lease, then one dibs booted, then a shut-down one, newest runtime first. dibs never creates, clones or erases a device
on its own; only doctor --delete-unavailable and --delete-stale-runtimes delete, and only what doctor flagged.
take --boot boots the simulators and emulators it leases (simctl boot and bootstatus; an emulator on a free even console
port from 5554, headless with --headless or outside a graphical session) and answers when they are ready; it refuses a boot
past limits.max_booted or limits.memory_budget_gb (exit 14). An emulator dibs booted within limits.boot_timeout_sec that its
last holder left running is ended and booted again for the next one; its saved data stays. give shuts down only what dibs booted, unless --keep-booted.
run holds its --take leases and pool slot while the command runs and kills the command's whole process group at the end. Then it
gives the leases back, also one that the command itself gave back and took again.
SIGTERM to run ends the group early: what still runs 10 s later gets SIGKILL. A signal while take --boot or run --boot boots a
device shuts down what the call started and gives its leases back (exit 128 plus the signal number).
Output is JSON on stdout. A resource a|b takes the first free of a and b; busy when none is. port+N is the port N above
the port taken in the same call. Leases never wait unless you pass --wait; pools wait up to --timeout (default 1800 s).
A lease of a dead process or a removed worktree is dropped on the next take, list or doctor.
Exit: 0 ok, 1 usage or error, 2 busy, 3 not a known device or a class with no match, 4 not owner, 5 pool timeout, 6 booted without a lease,
7 no free port, 8 probe failed (simctl, adb or lsof missing, slow or broken), 9 give of an id that holds no lease,
10 doctor has findings, 11 registry stayed locked, 12 adopt of a device that is not booted, 13 boot failed, 14 over the cap or the memory budget.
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
      boot: { type: 'boolean', default: false },
      headless: { type: 'boolean', default: false },
      'keep-booted': { type: 'boolean', default: false },
      take: { type: 'string', multiple: true },
      'delete-unavailable': { type: 'boolean', default: false },
      'delete-stale-runtimes': { type: 'boolean', default: false },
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
  if (values.headless && !values.boot) throw new Error('--headless needs --boot');
  const stop = new AbortController();
  let bootIo: BootIo | null = null;
  const io = () => (bootIo ??= realBootIo(realIo().emulatorBin, stop.signal));

  // Shuts down what dibs booted and nobody has held for limits.idle_minutes. Run before a take, a give and a doctor, so
  // an idle device does not outlive its time because no daemon watches the clock. A probe that cannot answer skips it there.
  const reapIdle = (strict: boolean) => {
    const rows = bootRows(db);
    if (rows.length === 0) return [];
    const platforms = new Set<Platform>(rows.map((r) => r.platform));
    try {
      return reap(db, inventory().limits, deps.booted(platforms, probeDeadline()), platforms, io(), deps.now(), deps);
    } catch (e) {
      if (strict || !(e instanceof MachineError) || e.code !== 'probe-failed') throw e;
      return [];
    }
  };
  // Ctrl-C also ends the probe a take is asking, and that error is thrown before the handler of the signal has run.
  const takeUntilStop = async (attempt: () => Lease[], waitSec: number): Promise<Lease[]> => {
    try {
      return await takeWaiting(attempt, waitSec, (ms) => pause(ms, stop.signal));
    } catch (e) {
      await signalsSeen();
      stop.signal.throwIfAborted();
      throw e;
    }
  };
  // Before each attempt of a take: a device whose dibs was killed while shutting it down stays busy until a reap has ended it.
  const reapDue = () => {
    if (bootRows(db).some((r) => r.due === 1)) reapIdle(false);
  };
  // Boots what a take planned. A failed boot, or a signal before the end, shuts down what this call started and gives back
  // what it leased, so a refused take leaves nothing behind, except a device whose lease it had lost by then or another call of
  // this owner boots. `own`: every lease the take answered.
  const bootPlanned = async (plan: BootPlan, own: Lease[]) => {
    const planned = plan.rows;
    const started: BootRow[] = [];
    let booting: BootRow[] = []; // the boot this call is in the middle of
    const unready = new Map<string, EmulatorProcess>(); // emulators this call started, until they are ready
    // The boot itself, not only its device: whoever plans or restarts it again gives the row another booted_at.
    const among = (list: BootRow[], r: BootRow) => list.some((s) => s.key === r.key && s.booted_at === r.booted_at);
    let failure: unknown;
    try {
      for (const t of plan.targets) {
        if (stop.signal.aborted) break;
        const row = planned.find((r) => r.key === t.key);
        // The emulator a restart ends is this call's to clean up only if it leased it: a retry leaves the mark for the next one.
        if (row && t.restart && row.due === RESTART_DUE && plan.created.some((l) => l.resource === t.resource)) started.push(row);
        const claimed = t.resume ? null : t.restart ? await endLeftRunning(db, t, own, io(), deps.now) : claimBoot(db, t, own, row, deps.now());
        booting = claimed ? [claimed] : [];
        started.push(...booting);
        // Another call of this owner may have planned the boot again, on another console port.
        const { serial, port } = claimed ?? bootRows(db).find((r) => r.key === t.key) ?? t;
        await bootDevice({ ...t, serial, port, resume: !claimed }, io(), { headless: values.headless, timeoutSec: plan.limits.boot_timeout_sec, logPath: emulatorLog(home, t.key), started: (proc) => unready.set(t.key, proc) });
        unready.delete(t.key);
        booting = [];
      }
    } catch (e) {
      failure = e;
    }
    await signalsSeen();
    if (stop.signal.aborted) failure = stop.signal.reason;
    if (!failure) return;
    // A shutdown that fails keeps its row (due), so reap ends the device later; a boot of an earlier call is not ours to end,
    // nor is one of a later holder who restarted the emulator under us: that one has the same serial and another booted_at.
    // A device the next holder has leased but not restarted still has our booted_at: only the lease tells. Without a lease nothing is
    // ours to end: whoever ended the lease has shut the device down or started its idle time, and a take that has just swept it is about
    // to lease the device. Only a boot cut short goes all the same, or the next take would wait for it.
    const failed = tx(db, () => {
      const mine = bootRows(db).filter((r) =>
        (among(started, r) || (r.due === START_DUE && among(planned, r))) && (holds(db, [r.resource, r.key], own) || (among(booting, r) && !leasedSince(db, r.resource, own))));
      for (const r of mine) db.prepare('DELETE FROM booted WHERE key = ?').run(r.key);
      return mine.filter((r) => r.due !== START_DUE);
    });
    const starting = stop.signal.aborted ? failed.filter((r) => unready.has(r.key)) : []; // after any other failure bootDevice has ended it
    for (const r of starting) await endStarting(rowOf(r), unready.get(r.key)!, io());
    const others = failed.filter((r) => !starting.includes(r));
    if (others.length) shutdownRows(db, others, io(), deps.now());
    // Another call of this owner may still boot what it has planned or claimed since: the lease stays with that boot. A shutdown that
    // has begun (due 1) is no boot: that call has failed too. One transaction, or a take that is still probing plans a boot in between.
    const given = tx(db, () => {
      const theirs = bootRows(db).filter((r) => r.due !== 1 && plan.targets.some((t) => t.key === r.key && !t.resume) && !among(started, r) && !among(planned, r));
      return dropOwn(db, plan.created.filter((l) => !theirs.some((r) => r.resource === l.resource)));
    });
    // The idle time of a device that was already running starts again, or no reap would ever end it. A device this call was to boot
    // first gets none: the call may not have reached it, and a reap would end it under whoever boots it by hand later.
    const firstBoots = plan.targets.filter((t) => !t.resume && !t.restart).map((t) => t.resource);
    afterGive(db, given.filter((l) => !firstBoots.includes(l.resource)), true, deps.now());
    throw failure;
  };
  const newPlan = (): BootPlan => ({ limits: inventory().limits, boot: values.boot, targets: [], rows: [], created: [] });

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
    if (cmd === 'take' || cmd === 'give' || cmd === 'doctor') reapIdle(false);
    switch (cmd) {
      case 'take': {
        const inv = withDevices(rest);
        const o = owner();
        const plan = newPlan();
        const attempt = () => {
          plan.targets.length = plan.created.length = 0; // a retry of --wait plans again
          reapDue();
          return take(db, inv, o, rest, values.note ?? null, deps, plan);
        };
        const wait = values.wait === undefined ? 0 : num(values.wait, '--wait');
        if (values.boot) catchSignals(stop);
        const leases = await takeUntilStop(attempt, wait);
        await bootPlanned(plan, leases);
        out({ leases, ...(values.boot && { booted: bootRows(db).filter((r) => plan.targets.some((t) => t.key === r.key)).map((r) => ({ resource: r.resource, platform: r.platform, serial: r.serial })) }) });
        return 0;
      }
      case 'give': {
        const explicit = values.run || values.checkout || values.human;
        const given = give(db, values.force && !explicit ? null : owner(), rest, values.force);
        const claimed = afterGive(db, given, values['keep-booted'], deps.now());
        const shut = claimed.length ? shutdownRows(db, claimed, io(), deps.now()) : [];
        out({ leases: given, ...(shut.length && { shutdown: shut }) });
        if (shut.some((r) => !r.ok)) throw new MachineError('probe-failed', `could not shut down: ${shut.filter((r) => !r.ok).map((r) => `${r.resource} (${r.error})`).join('; ')}`, shut);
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
      case 'reap':
        out({ shutdown: reapIdle(true) });
        return 0;
      case 'run': {
        const takes = values.take ?? [];
        if (!values.pool && takes.length === 0) throw new Error('run needs --pool <name> or --take <selector>');
        const o = owner();
        let plan: BootPlan | null = null;
        let given: Lease[] = [];
        const run = randomUUID();
        const hooks = takes.length === 0 ? {} : {
          setup: async () => {
            const inv = withDevices(takes);
            const p = (plan = newPlan());
            const wait = values.wait === undefined ? 0 : num(values.wait, '--wait');
            const attempt = () => {
              p.targets.length = p.created.length = 0;
              reapDue();
              return take(db, inv, o, takes, values.note ?? null, deps, p);
            };
            if (values.boot) catchSignals(stop);
            const leases = await takeUntilStop(attempt, wait);
            await bootPlanned(p, leases); // gives back by itself what a failed boot leased, and only what no other call still boots
            given = p.created;
            return { ...Object.fromEntries(envVars(ownerEnv(db, inv, o))), [RUNS_ENV]: [...(deps.runs ?? []), run].join(',') };
          },
          // Only what this run or its command took is given back, and only a device dibs booted is shut down.
          teardown: async () => {
            if (given.length === 0) return;
            const leases = giveOwn(db, given, run);
            const claimed = afterGive(db, leases, values['keep-booted'], deps.now());
            if (claimed.length) shutdownRows(db, claimed, io(), deps.now());
          },
        };
        return await runInPool(db, inventory(), values.pool ?? null, o, rest, num(values.timeout, '--timeout'), hooks);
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
        try {
          const simctl = (args: string[]) => runTool('simctl', 'xcrun', ['simctl', ...args], [0], 10_000, probeDeadline());
          const hygiene = simulatorHygiene(simctl);
          const wanted = (k: string) => (k === 'unavailable-simulator' ? values['delete-unavailable'] : values['delete-stale-runtimes']);
          report.findings.push(...hygiene.findings.filter((f) => !wanted(f.kind)));
          const deleted = hygiene.remove.filter((r) => wanted(r.kind));
          for (const r of deleted) simctl(r.args);
          if (deleted.length) report.deleted = deleted.map(({ kind, id }) => ({ kind, id }));
        } catch (e) {
          // A Mac without Xcode has no simulators to check; any other failed probe is a finding like the others.
          if (!(e instanceof MachineError) || e.code !== 'probe-failed') throw e;
          if ((e.detail as { kind?: string } | undefined)?.kind !== 'missing') report.findings.push({ kind: 'probe-failed', message: e.message, detail: e.detail });
        }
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
  const error = err instanceof MachineError ? err.code : err instanceof Interrupted ? 'interrupted' : 'error';
  console.error(JSON.stringify({ error, message: err.message, detail: (err as MachineError).detail }));
  process.exitCode = err instanceof MachineError ? EXIT[err.code] : err instanceof Interrupted ? err.exit : 1;
}
