import { parseArgs } from 'node:util';
import { homedir } from 'node:os';
import { join, resolve as absolute } from 'node:path';
import { existsSync } from 'node:fs';
import { loadInventory, type Inventory } from './inventory.ts';
import { buildCatalog, deviceKeys, deviceSelectors, isClassSelector, isGroupSelector, namesOf, platformsOf, recordKey, resolve, taggedAs } from './catalog.ts';
import { discoverEach, firstPlatforms, realIo } from './discover.ts';
import { probeDeadline, type Platform } from './devices.ts';
import { bootedSims, listeningPorts, runningEmulators } from './devices.ts';
import { EXIT, MachineError } from './errors.ts';
import { Interrupted, catchSignals, pause, signalsSeen } from './interrupt.ts';
import { adopt, answerCall, devices, endCall, endRun, give, heldByOther, holdings, holds, leasedSince, leftToOther, list, noteCommand, openCall, openRegistry, passOnSince, prune, realDeps, recordedDevices, runEnv, runOwner, startRun, take, takeWaiting, tx, withStarts, type BootPlan, type Deps, type Lease } from './registry.ts';
import { bootDevice, endEmulator, endableBySerial, realBootIo, type BootIo, type BootTarget, type EmulatorProcess } from './boot.ts';
import { CHECK_DUE, RESTART_DUE, START_DUE, afterGive, bootRows, capWarnings, claimBoot, claimForShutdown, dropClaims, emulatorLog, endLeftRunning, noteBooted, reap, rowOf, shutdownRows, thisProcess, type BootRow } from './lifecycle.ts';
import { simulatorHygiene } from './hygiene.ts';
import { run as runTool } from './devices.ts';
import { CallerEnded, processOwnerId, resolveOwner, type Owner } from './owner.ts';
import { doctor } from './doctor.ts';
import { envSh, envVars, namesIn, ownerEnv, sharedNames, upper, type OwnerEnv } from './env.ts';
import { disk, runInPool, slots } from './pools.ts';
import { skill, staleSkills } from './skill.ts';
import { ownVersion } from './store.ts';
import { afterCommand, setMode, updateNow, updateStatus } from './update.ts';
import { hasState, noteRestored, restoresAs, save, startMode } from './saved.ts';

const USAGE = `dibs — leases and pools of this machine

  dibs take <device|class|port|port+N>... [owner] [--note <text>] [--wait <sec>] [--boot [--headless] [--saved]]
  dibs save <emulator> [owner]  save the state of an emulator you hold, for --boot --saved to start it from
  dibs give [<resource>...] [owner] [--force] [--keep-booted]
  dibs adopt <device> [owner]  lease a simulator or emulator that is booted without a lease
  dibs env [owner] [--format json|sh]   the devices and ports one owner holds
  dibs run [--take <selector>]... [--pool <name>] [--note <text>] [--wait <sec>] [--timeout <sec>] [--boot [--headless] [--saved]] [--keep-booted] [owner] -- <command>...
  dibs reap                    shut down what dibs booted and nobody has held for limits.idle_minutes
  dibs list
  dibs devices                 discovered devices, each with class, boot state, serial and its lease or null
  dibs doctor [--fix] [--delete-unavailable] [--delete-stale-runtimes]
                               sweep dead owners; flag old leases and pool slots, leases of a killed run, devices booted
                               without a lease, unavailable simulators and unusable runtime images (deleted only with their flag), and an installed agent
                               skill that differs from the shipped one
  dibs prune
  dibs disk [--path <dir>]
  dibs skill install|remove [--dry-run]   write or delete the agent skill in ~/.agents/skills/dibs and ~/.claude/skills/dibs
  dibs update                  install the newest dibs now; while leases are held, it waits for the last give
  dibs update auto|notify|off  install fixes by itself, only say that a newer dibs is out (the default), or never ask
  dibs --version

owner is --run <id>, --checkout <path> or --human. With none, the owner is the root of the git worktree you are in
(in a submodule, of the checkout around it), and outside git the process that called dibs (pid plus start time). A human needs --human.
Outside git, a call that the command of a dibs run --take makes has the owner of that run, unless that is the human.
An empty --run or --checkout is an error. --checkout must exist, except for give and env.
A device is named by id, udid, avd name or serial, and give takes each of these; a port is given back as port:<number>.
give also takes the class, tag, a|b, port or port+N of a take and gives back your own lease that matches. When more of your leases
match than you named, it gives nothing back and names them (exit 1).
A class is ios:iphone, ios:iphone@27 (runtime major), ios:ipad, android:phone or android:tablet; tag:<name> uses a tag of
inventory.yaml. A class takes the first free device: your own
lease, then one dibs booted, then a shut-down one, newest runtime first. dibs never creates, clones or erases a device
on its own; only doctor --delete-unavailable and --delete-stale-runtimes delete, and only what doctor flagged.
--saved (emulators only) starts each emulator from the state dibs save wrote and DISCARDS everything on it since that
save: apps, data, settings and files. Every --saved call restores again, ending a running emulator first; it joins a restore
another call of the owner is making, and is busy (exit 2) while another run or boot of the owner uses the emulator.
With no usable state the call fails (exit 13).
A state is kept for starts with a window and one for starts without; each takes a few GB on disk. dibs save replaces
the state of the way the emulator runs now; an emulator deletes a state it cannot load, so save again after updates.
take --boot boots the simulators and emulators it leases (simctl boot and bootstatus; an emulator on a free even console
port from 5554, headless with --headless or outside a graphical session) and answers when they are ready; it refuses a boot
past limits.max_booted or limits.memory_budget_gb (exit 14). An emulator dibs booted within limits.boot_timeout_sec that its
last holder left running is ended and booted again for the next one: with --saved from the state dibs save wrote, else from its
quick-boot state default_boot when that loads, which drops everything that came after it, else from its disk with everything kept.
give shuts down only what dibs booted, unless --keep-booted.
run holds its --take leases and pool slot while the command runs and kills the command's whole process group at the end. Then it
gives the leases back, also one that the command itself gave back and took again, but not what another call of the same owner
got or still waits for.
SIGTERM to run ends the group early: what still runs 10 s later gets SIGKILL. SIGINT, SIGHUP and SIGQUIT
are only passed on. Any of the four while take --boot boots a device, or before run --take starts its command, shuts down what the
call started and gives its leases back, except what another call of the same owner uses (exit 128 plus the signal number).
A command refuses a flag that its line above does not list, and a flag other than --take given twice with a value (exit 1).
env, reap, list, devices, doctor, prune and disk also refuse a word after their name (exit 1).
run also refuses --timeout without --pool, and --wait, --note, --boot or --keep-booted without --take: they would do nothing.
Output is JSON on stdout. A resource a|b takes the first free of a and b; busy when none is. port+N is the port N above
the port taken in the same call, and a give of that port gives it back too. Leases never wait unless you pass --wait, which also
retries a locked registry; pools wait up to --timeout (default 1800 s). A lease of a dead process or a removed worktree is dropped on
the next take, list or doctor. What a dibs run --take leased for a process stays until its command ends. That of a dibs killed while it
shut a device down stays until a take, give, doctor or reap has ended the device. doctor flags the lease of a killed dibs run and a
checkout lease older than 24 h, and --fix drops neither.
Exit: 0 ok, 1 usage or error, 2 busy, 3 not a known device, a class with no match or a pool not in the inventory, 4 not owner, 5 pool timeout, 6 booted without a lease,
7 no free port, 8 probe failed (simctl, adb, emulator or lsof missing, slow or broken), 9 give or save of an id that holds no lease, or give of a class or port of which you hold none,
10 doctor has findings, 11 registry stayed locked, 12 adopt or save of a device that is not booted, 13 boot failed, 14 over the cap or the memory budget,
15 the emulator did not save its state.
\`run\` otherwise exits with the command's code.
A skill folder that differs from the shipped one is moved to $DIBS_HOME/skill-backups first.
Once a day dibs reads the newest version from its Homebrew formula on GitHub, and tells a terminal when yours is older. With
dibs update auto it installs a release that raises only the third number, a day after it first saw it and while no lease or
pool slot is held, and refreshes the agent skill folders that nobody edited. dibs update off or DIBS_NO_UPDATE_CHECK=1 stops
it; CI and a build from source never ask. A release that dibs installed itself lives in ~/Library/Application Support/dibs.
Home: $DIBS_HOME, else $MACHINE_HOME, else ~/.machine (leases.db, inventory.yaml, optional).`;

const OWNER = ['run', 'checkout', 'human'];

// The flags each command reads. The parser knows one set of flags for all commands: without this table, a flag that the command
// ignores (take --timeout, list --run) passes for one that works.
const FLAGS = {
  take: [...OWNER, 'note', 'wait', 'boot', 'headless', 'saved'],
  save: OWNER,
  give: [...OWNER, 'force', 'keep-booted'],
  adopt: OWNER,
  env: [...OWNER, 'format'],
  run: [...OWNER, 'take', 'pool', 'note', 'wait', 'timeout', 'boot', 'headless', 'saved', 'keep-booted'],
  reap: [],
  list: [],
  devices: [],
  doctor: ['fix', 'delete-unavailable', 'delete-stale-runtimes'],
  prune: [],
  disk: ['path'],
  skill: ['dry-run'],
  update: [],
} satisfies Record<string, string[]>;

// The commands that read no word after their name. The others judge their words themselves.
const WORDLESS = new Set(['env', 'reap', 'list', 'devices', 'doctor', 'prune', 'disk']);

// These flags of run act only on the slot of --pool or on the leases of --take.
const RUN_NEEDS = [['timeout', 'pool'], ['wait', 'take'], ['note', 'take'], ['boot', 'take'], ['keep-booted', 'take']] as const;

const homeDir = (): string => process.env.DIBS_HOME ?? process.env.MACHINE_HOME ?? join(homedir(), '.machine');

const isCommand = (cmd: string): cmd is keyof typeof FLAGS => Object.hasOwn(FLAGS, cmd);

// Number() alone reads '' as 0 and 0x10 as 16.
const seconds = (v: string, flag: string): number => {
  const n = /^\d+(\.\d+)?$/.test(v) ? Number(v) : NaN;
  if (!Number.isFinite(n)) throw new Error(`${flag} must be seconds >= 0, such as 30 or 0.5`);
  return n;
};

// SQLite does not serve the waiting calls in turn, so one can wait out its time while others come and go. For a step that
// changed nothing when it failed.
function again<T>(step: () => T): T {
  try {
    return step();
  } catch (e) {
    if (!(e instanceof MachineError) || e.code !== 'registry-locked') throw e;
    return step();
  }
}

async function main(argv: string[]): Promise<number> {
  const { values, positionals, tokens } = parseArgs({
    args: argv,
    tokens: true,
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
      saved: { type: 'boolean', default: false },
      take: { type: 'string', multiple: true },
      'delete-unavailable': { type: 'boolean', default: false },
      'delete-stale-runtimes': { type: 'boolean', default: false },
      help: { type: 'boolean', short: 'h', default: false },
      version: { type: 'boolean', default: false },
    },
  });
  const [cmd, ...rest] = positionals;
  if (values.version) {
    console.log(ownVersion());
    return 0;
  }
  if (values.help || !cmd) {
    console.log(USAGE);
    return values.help ? 0 : 1;
  }
  if (!isCommand(cmd)) throw new Error(`unknown command "${cmd}": dibs --help lists the commands`);
  const given = tokens.flatMap((t) => (t.kind === 'option' ? [t.name] : []));
  const read: string[] = FLAGS[cmd];
  const unread = [...new Set(given)].filter((f) => !read.includes(f)).map((f) => `--${f}`);
  if (WORDLESS.has(cmd)) unread.push(...rest.map((w) => `"${w}"`));
  if (unread.length) throw new Error(`${cmd} does not use ${unread.join(', ')}`);
  // A flag that may repeat has a list as its value, one without a value has true.
  const twice = given.find((f, i) => given.indexOf(f) < i && typeof values[f as keyof typeof values] === 'string');
  if (twice) throw new Error(`--${twice} takes one value and is given twice`);
  // Resolved on demand: reading commands must not fail for lack of an owner.
  const owner = (mayBeGone = false) => resolveOwner(values, process.cwd(), process.ppid, mayBeGone, () => runOwner(deps));

  const home = homeDir();
  const inventory = () => loadInventory(join(home, 'inventory.yaml'));
  // The inventory with its device list filled by discovery. Discovery runs only when the answer needs it: not for
  // `port`, not for a listed (old-style) inventory unless a selector is a class or a tag, and a class-only call
  // neither lists cabled devices nor tolerates a missing tool (exit 8, not "no device matches").
  const warnings: string[] = [];
  // `named` null: everything. `failures` gets the errors of the platforms that did not answer, when the caller reports them
  // itself; otherwise the first is raised if a selector names nothing in what the others answered, or with `named` null if
  // they answered no device at all.
  const discovered = (inv: Inventory, named: string[] | null, failures?: MachineError[]): Inventory => {
    const parts = (named ?? []).flatMap((s) => s.split('|'));
    const classOnly = !!named && named.every(isClassSelector);
    const platforms: Set<Platform> = named ? platformsOf(named) : new Set(['ios', 'android']);
    const answered = (devices: Inventory['devices']) => parts.every((p) => resolve(devices, p).length > 0);
    const byId = !!named && !parts.some(isGroupSelector);
    const found = discoverEach(
      firstPlatforms(parts.map((p) => (Object.hasOwn(inv.pin, p) ? inv.pin[p]! : p))).filter((p) => platforms.has(p)),
      () => realIo(probeDeadline()), !classOnly, !classOnly,
      (devices) => byId && answered(buildCatalog(inv, devices)),
    );
    const devices = buildCatalog(inv, found.devices);
    if (failures) failures.push(...found.failed);
    else if (found.failed.length && (named ? !answered(devices) : !found.devices.length)) throw found.failed[0]!;
    warnings.push(...found.warnings);
    return { ...inv, devices };
  };
  const withDevices = (selectors: string[] | null, failures?: MachineError[]): Inventory => {
    const inv = inventory();
    const named = selectors && deviceSelectors(selectors);
    if (inv.listed && !(named ?? []).some((s) => s.split('|').some(isGroupSelector))) return { ...inv, devices: buildCatalog(inv, []) };
    if (named && named.length === 0) return inv;
    return discovered(inv, named, failures);
  };

  const out = (v: unknown) => console.log(JSON.stringify(v, null, 2));
  // A pin leaves the id of a listed device as it is, so only a rename helps there. A lease held under a listed id or a pin keeps the old
  // name after the rename, and a take of its owner under the new one adds a second lease: hence the give first, and the look at dibs list,
  // since anyone may have taken the device after the give. The lease of a device without a pin is found by its udid, AVD name or serial, so
  // that one can be pinned while it is held.
  const warnShared = (e: OwnerEnv, { listed, pin }: Inventory) => {
    const rename = (key: string) => `give one of them back and, once dibs list shows no lease of it, rename its id under ${key}: in inventory.yaml`;
    for (const ids of sharedNames(e)) {
      const unpinned = ids.filter((id) => !Object.hasOwn(pin, id));
      const fix = listed ? rename('devices') : unpinned.length ? `pin ${unpinned.join(' or ')} under another id in inventory.yaml` : rename('pin');
      console.error(`dibs: ${ids.join(' and ')} would share one DIBS_DEVICE_ variable, so neither is set: ${fix}`);
    }
  };
  const deps = realDeps(bootedSims, listeningPorts);
  if (values.headless && !values.boot) throw new Error('--headless needs --boot');
  if (values.saved && !values.boot) throw new Error('--saved needs --boot');
  for (const [flag, needs] of cmd === 'run' ? RUN_NEEDS : []) {
    if (given.includes(flag) && !given.includes(needs)) throw new Error(`run --${flag} needs --${needs}`);
  }
  const wait = values.wait === undefined ? 0 : seconds(values.wait, '--wait');
  const timeout = seconds(values.timeout, '--timeout');
  const stop = new AbortController();
  let bootIo: BootIo | null = null;
  const io = () => (bootIo ??= realBootIo(realIo().emulatorBin, stop.signal));

  // Shuts down what dibs booted and nobody has held for limits.idle_minutes. Run before a take, a give and a doctor, so
  // an idle device does not outlive its time because no daemon watches the clock. A platform whose probe cannot answer is left out; a strict
  // call reports that after the others are done.
  const reapIdle = (strict: boolean) => {
    const rows = bootRows(db);
    if (rows.length === 0) return [];
    const running = new Set<string>();
    const probed = new Set<Platform>();
    let failure: MachineError | undefined;
    for (const platform of new Set(rows.map((r) => r.platform))) {
      try {
        for (const key of deps.booted(new Set([platform]), probeDeadline())) running.add(key);
        probed.add(platform);
      } catch (e) {
        if (!(e instanceof MachineError) || e.code !== 'probe-failed') throw e;
        failure ??= e;
      }
    }
    let shut;
    try {
      shut = reap(db, inventory().limits, running, probed, io(), deps.now(), deps);
    } catch (e) {
      // A reap before a take or a give is a courtesy, so a locked registry does not fail the call.
      if (strict || !(e instanceof MachineError) || e.code !== 'registry-locked') throw e;
      // It may have claimed a device and not written its end. This process lives on, so the claim is freed here.
      again(() => dropClaims(db, deps));
      return [];
    }
    if (strict && failure) throw failure;
    return shut;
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
  // The names each word given to give stands for. An emulator serial is asked of adb first, since it moves to another AVD with the next
  // start, and a class needs discovery. Both before the write lock, which a slow tool must not hold. Only a class asks discovery: a held
  // device that it misses, such as an unplugged phone, would drop out of the matches unseen. All of it before the reap that opens the give:
  // that can end an emulator, and then neither adb nor a record leads from its serial to the lease.
  const giveNames = (words: string[]): ((word: string, by: Owner | null) => string[]) => {
    // Read once, at its first use: a broken inventory.yaml must not stop a give of all leases, of a port or of a name the caller has leased.
    let read: Inventory | undefined;
    const inv = () => (read ??= inventory());
    const partsOf = (word: string) => word.split('|').flatMap((part) => taggedAs(inv, part) ?? [part]);
    const parts = words.flatMap(partsOf);
    let running = new Map<string, string>();
    if (parts.some((w) => /^emulator-\d+$/.test(w))) {
      try {
        running = runningEmulators(probeDeadline());
      } catch (e) {
        if (!(e instanceof MachineError)) throw e; // no adb: the records of what dibs booted still answer
      }
    }
    const classes = parts.filter(isClassSelector);
    const found = classes.length ? withDevices(classes).devices : [];
    // Without the name a device was booted under: the file can have it on another device by now, and the two would count as one.
    const booted = bootRows(db).map((r) => ({ ...r, resource: r.key }));
    return (word, by) => partsOf(word).flatMap((part) => {
      if (isClassSelector(part)) return resolve(found, part).flatMap((d) => [d.id, ...namesOf(inv(), booted, recordKey(d))]);
      // The name of a lease of the caller means that lease here too, as when it is the whole word, whatever device the file has under it now.
      // The name of somebody else's does not: the file can have it on a device of the caller by now.
      const held = by ? holdings(db, by).flatMap((h) => (h.resource === part && h.key ? [h.key] : [])) : [];
      if (held.length) return held;
      const avd = [...running].find(([, serial]) => serial === part)?.[0];
      return namesOf(inv(), avd ? [] : booted, avd ?? part);
    });
  };
  // Boots what a take planned. A call that fails, or gets a signal before the end, shuts down what it started and gives back what it
  // leased, so a refused take leaves nothing behind. Two things stay: a device whose lease it had lost by then, and whatever another call
  // of this owner has answered with or still boots. The last such call to fail cleans up for all. `own`: every lease the take answered.
  // `ready` runs once all are up. `answer` records that the call has them: with --boot and for a run, in one transaction with the check
  // that all of them still stand. It gets the deps of withStarts.
  const bootPlanned = async <T>(plan: BootPlan, own: Lease[], answer: (deps: Deps) => T, ready?: () => Promise<void>): Promise<T> => {
    // The boot this call is in the middle of: `row` once it has claimed the start, `proc` once its emulator runs.
    let boot = null as { target: BootTarget; row: BootRow | null; proc?: EmulatorProcess } | null;
    const started: { row: BootRow; proc: EmulatorProcess }[] = [];
    const ranSims: BootRow[] = []; // simulators this call ran `simctl` on
    let failure: unknown;
    try {
      for (const t of plan.targets) {
        if (stop.signal.aborted) break;
        const current: NonNullable<typeof boot> = (boot = { target: t, row: null });
        const planned = plan.rows.find((r) => r.key === t.key);
        const start = { mode: startMode(values.headless, io().aqua), restored: values.saved };
        current.row = t.resume ? null : t.restart ? await endLeftRunning(db, t, own, io(), deps.now, undefined, start) : claimBoot(db, t, own, planned, deps.now(), start);
        // Another call of this owner may have planned the boot again, on another console port.
        const booting = current.row ?? bootRows(db).find((r) => r.key === t.key);
        // Another call of this owner may have started it since the take, without the state.
        if (values.saved && !current.row && !(booting && restoresAs(db, booting, start.mode))) {
          throw new MachineError('busy', `busy: ${t.resource} is being started without its saved state by another call of its owner`, { resource: t.resource });
        }
        const { serial, port } = booting ?? t;
        if (t.platform === 'ios') ranSims.push(current.row ?? booting ?? { key: t.key, resource: t.resource, platform: t.platform, serial, port, booted_at: deps.now(), idle_since: null, due: 0 });
        await bootDevice({ ...t, serial, port, resume: !current.row }, io(), { headless: values.headless, timeoutSec: plan.limits.boot_timeout_sec, logPath: emulatorLog(home, t.key), saved: values.saved ? start.mode : undefined, started: (proc) => started.push({ row: current.row!, proc: (current.proc = proc) }) });
        if (values.saved && current.row) noteRestored(db, current.row);
        if (booting?.due === CHECK_DUE) noteBooted(db, booting);
        boot = null;
      }
      if (!stop.signal.aborted) await ready?.();
    } catch (e) {
      failure = e;
    }
    await signalsSeen();
    if (stop.signal.aborted) failure = stop.signal.reason;
    if (!failure) {
      if (!plan.call) return answer(deps);
      // A give or a sweep can end a lease while its device, or a later one, boots, or while a run looks up what else its owner holds.
      try {
        const known = withStarts(db, deps);
        const done = tx(db, (): { lost: Lease } | { value: T } => {
          const lost = own.find((l) => !holds(db, [l.resource], [l]));
          return lost ? { lost } : { value: answer(known) };
        });
        if ('value' in done) return done.value;
        const { resource } = done.lost;
        failure = new MachineError('boot-failed', `${resource} is not yours any more: its lease ended before this call was done`, { resource });
      } catch (e) {
        failure = e; // a registry that stayed locked: what was booted must not stay up unanswered
      }
    }
    const call = plan.call!;
    let known = deps;
    const judged = <T>(step: () => T): T => {
      known = withStarts(db, deps);
      return tx(db, step);
    };
    const names = (r: { resource: string; key: string }) => [r.resource, r.key];
    // Also by the device: another take of the owner, by another id, can have given the record the name of its own lease.
    const mine = (r: BootRow) => own.filter((l) => holds(db, [l.resource], [l]) && (names(r).includes(l.resource) || recordedDevices(db, l.resource).includes(r.key)));
    // The boot itself, not only its device: whoever plans or restarts it again gives the row another booted_at.
    const same = (a: BootRow, b: BootRow | null | undefined) => a.key === b?.key && a.booted_at === b.booted_at;
    // Without a lease nothing is ours to end: whoever ended the lease has shut the device down or started its idle time, and a take that has
    // just swept it is about to lease the device. Only a boot cut short goes all the same, or the next take would wait for it. A device
    // the next holder has leased but not restarted still has our booted_at: only the lease tells.
    // Under a lease the last of the calls that boot ends what was booted for them, unless the owner uses the device under a lease by another
    // id. A device that an earlier call booted is not theirs, and an emulator a take restarts is only if they leased it: a retry leaves the
    // mark for the next one. One whose boot an earlier call never saw to finish is ended by the call that waited for it in vain. Its holder
    // may use it as it runs, so none of these ends it: a signal, a call beside a dibs run of the owner, and one during which another call of
    // the owner was answered with it.
    const ends = (r: BootRow): boolean => {
      const held = mine(r);
      if (!held.length) return same(r, boot?.row) && !leasedSince(db, r.resource, own);
      const open = held.map((l) => openCall(db, l, call, known)).find(Boolean);
      if (!open?.last || leftToOther(db, r.key, own, call, open.since, known)) return false;
      const waitedFor = r.key === boot?.target.key;
      if (r.due === RESTART_DUE) return open.goes && waitedFor;
      if (r.due !== 0 && r.due !== CHECK_DUE) return false;
      return r.booted_at >= open.since || (r.due === CHECK_DUE && open.alone && open.since !== 'never' && !stop.signal.aborted && waitedFor);
    };
    // In one transaction, or a take that is still probing joins a boot that has just been given up. The devices this call has to end stay
    // leased and due until they are down: a take of the same owner is busy until then, and a dibs killed before that leaves them to reap.
    // A device that was already running gets its idle time in the transaction that frees its lease, or a dibs killed in between would leave
    // it for good. A device this call was to boot first gets none: the call may not have reached it, and a reap would end it under whoever
    // boots it by hand later.
    const firstBoots = plan.targets.filter((t) => !t.resume && !t.restart).map((t) => t.resource);
    const free = (leases: Lease[]) => {
      const given = endCall(db, leases, call, known);
      // A device this call was to boot and never started keeps no record: with its lease gone, reap would take it for one left running
      // and end what someone boots by hand.
      for (const r of bootRows(db)) {
        if (given.some((l) => l.resource === r.resource) && firstBoots.includes(r.resource) && plan.rows.some((p) => same(r, p))) db.prepare('DELETE FROM booted WHERE key = ?').run(r.key);
      }
      afterGive(db, given.filter((l) => !firstBoots.includes(l.resource)), true, deps.now());
    };
    // `endable`: whether adb can end the emulator this call was starting. Null when that is not known and decides whether it can stay.
    const release = (endable: boolean | null) => judged(() => {
      const rows = bootRows(db);
      const lost = !!boot && !holds(db, names(boot.target), own);
      const stays = !!boot?.proc && !lost && !rows.some((r) => same(r, boot?.row) && ends(r));
      if (stays && endable === null) return null;
      const ending = rows.filter((r) => ends(r) || (stays && !endable && same(r, boot?.row)));
      // A plain give early in a boot finds nothing to end and drops the record, while `bootstatus -b` or the emulator goes on booting.
      // With neither lease nor record nothing else would end it, so it is claimed for shutdown. Another owner can have leased it under a
      // name it got since.
      const leased = db.prepare('SELECT 1 FROM leases LEFT JOIN leased_devices USING (resource) WHERE resource IN (?, ?) OR key = ?');
      const orphans = [...ranSims, ...started.filter((s) => !s.proc.exited()).map((s) => s.row)]
        .filter((r) => !rows.some((x) => x.key === r.key) && !leased.get(r.resource, r.key, r.key));
      for (const r of orphans) claimForShutdown(db, r, deps.now());
      for (const r of rows) {
        // A start this call planned and never made goes now and not with its lease, or the cap would count it as a boot in progress. Also when
        // this call has no lease on it any more: a take of the owner by another id of the device has moved the record to its lease.
        if (r.due === START_DUE ? plan.rows.some((p) => same(r, p)) : !mine(r).length && ending.includes(r)) db.prepare('DELETE FROM booted WHERE key = ?').run(r.key);
        else if (ending.includes(r)) db.prepare('UPDATE booted SET due = 1 WHERE key = ?').run(r.key);
      }
      for (const l of own) {
        const open = openCall(db, l, call, known);
        if (open?.last) passOnSince(db, l.resource, open.since);
      }
      const busy = own.filter((l) => ending.some((r) => mine(r).includes(l)));
      free(own.filter((l) => !busy.includes(l)));
      return { ending: [...ending, ...orphans], busy, orphans, lost };
    });
    let endable: boolean | null = null;
    const { ending, busy, orphans, lost } = release(null) ?? release((endable = await endableBySerial(rowOf(boot!.row!), boot!.proc!, io())))!;
    // A failed boot ends with its process, whoever has leased the device by now. After a signal that holder may still wait for it.
    if (boot?.proc && !stop.signal.aborted && lost && !ending.some((r) => same(r, boot?.row))) boot.proc.kill();
    // One that exited by itself after it was ready is left to adb: its process id may belong to another program by now.
    const procOf = (r: BootRow) => started.find((s) => same(r, s.row) && (s.proc === boot?.proc || !s.proc.exited()))?.proc;
    const emulators = ending.filter((r) => r.platform === 'android').map((row) => ({ row, proc: procOf(row) }));
    // Side by side: whoever signalled this call may send SIGKILL 15 s later.
    await Promise.all(emulators.map(({ row, proc }) => endEmulator(rowOf(row), proc, io(), !same(row, boot?.row) || endable !== false)));
    // An orphan's claim is a lease of its own, which shutdownRows below gives up with the record.
    const ended = emulators.filter((e) => e.proc && !orphans.some((o) => o.key === e.row.key)).map((e) => e.row);
    // A shutdown that fails keeps its row (due), so reap ends the device later. endEmulator has waited for these emulators.
    const others = ending.filter((r) => !ended.includes(r));
    if (others.length) shutdownRows(db, others, io(), deps.now(), 0);
    judged(() => {
      for (const r of ended) db.prepare('DELETE FROM booted WHERE key = ? AND booted_at = ? AND due = 1').run(r.key, r.booted_at);
      free(busy);
    });
    throw failure;
  };
  const savedPlan = () => {
    const mode = startMode(values.headless, io().aqua);
    const { avdHome } = realIo();
    return { mode, has: (avd: string) => hasState(avdHome, avd, mode) };
  };
  const newPlan = (call?: string): BootPlan => ({ limits: inventory().limits, boot: values.boot, ...(values.saved && { saved: savedPlan() }), call, targets: [], rows: [], created: [] });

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

  if (cmd === 'update') {
    const [mode, ...extra] = rest;
    if (extra.length || (mode !== undefined && mode !== 'auto' && mode !== 'notify' && mode !== 'off')) throw new Error('update takes nothing, or auto, notify or off');
    if (mode === undefined) out(await updateNow(absolute(home)));
    else {
      setMode(absolute(home), mode);
      out({ mode });
    }
    return 0;
  }

  const db = openRegistry(home);
  // The devices an owner holds, each by a name that `resolve` finds.
  const heldBy = (o: Owner) => holdings(db, o).map((h) => h.key ?? h.resource);
  // The devices of what an owner holds, for its variables. A lease that only a failed platform could name is left out, with a
  // warning. When nothing the owner holds can be named, the failure is the answer.
  const withHeld = (o: Owner): Inventory => {
    const inv = inventory();
    if (inv.listed) return withDevices(null); // the file's own devices, with their pins and excludes: nothing is probed
    const held = heldBy(o);
    if (held.length === 0) return inv;
    const failures: MachineError[] = [];
    const found = discovered(inv, held, failures);
    if (failures.length && !held.some((h) => resolve(found.devices, h).length)) throw failures[0]!;
    return found;
  };
  try {
    const namesOfWord = cmd === 'give' ? giveNames(rest) : undefined;
    const reaped = cmd === 'take' || cmd === 'give' || cmd === 'doctor' ? reapIdle(false) : [];
    switch (cmd) {
      case 'take': {
        const inv = withDevices(rest);
        const o = owner();
        const call = values.boot ? thisProcess() : undefined;
        const plan = newPlan(call);
        const attempt = () => {
          plan.targets.length = plan.created.length = 0; // a retry of --wait plans again
          reapDue();
          return take(db, inv, o, rest, values.note ?? null, deps, plan);
        };
        if (values.boot) catchSignals(stop);
        const leases = await takeUntilStop(attempt, wait);
        await bootPlanned(plan, leases, (known) => {
          if (call) answerCall(db, leases, call, known);
        });
        const uncounted = capWarnings(plan.uncounted);
        out({ leases, ...(values.boot && { booted: bootRows(db).filter((r) => plan.targets.some((t) => t.key === r.key)).map((r) => ({ resource: r.resource, platform: r.platform, serial: r.serial })) }), ...(uncounted.length && { warnings: uncounted }) });
        return 0;
      }
      case 'give': {
        const explicit = values.run !== undefined || values.checkout !== undefined || values.human;
        const by = values.force && !explicit ? null : owner(true);
        thisProcess(); // before the lock, because it may ask ps
        // One transaction: a dibs that stops between the two would leave a device with neither a lease nor an idle time.
        const { given, claimed, names } = again(() => tx(db, () => {
          const leased = db.prepare('SELECT resource, key FROM leased_devices').all() as { resource: string; key: string }[]; // goes with the leases
          const given = give(db, by, rest, values.force, (word) => namesOfWord!(word, by));
          const names = given.flatMap((l) => [l.resource, ...leased.filter((d) => d.resource === l.resource).map((d) => d.key)]);
          return { given, claimed: afterGive(db, given, values['keep-booted'], deps.now()), names };
        }));
        // The reap above may have ended a device under a lease given here, after a failed boot. One it could not end is tried again below.
        const shut = [...reaped.filter((r) => r.ok && names.includes(r.resource)), ...(claimed.length ? shutdownRows(db, claimed, io(), deps.now()) : [])];
        out({ leases: given, ...(shut.length && { shutdown: shut }) });
        if (shut.some((r) => !r.ok)) throw new MachineError('probe-failed', `could not shut down: ${shut.filter((r) => !r.ok).map((r) => `${r.resource} (${r.error})`).join('; ')}`, shut);
        return 0;
      }
      case 'save': {
        if (rest.length !== 1) throw new Error('save needs one emulator');
        const found = resolve(withDevices(rest).devices, rest[0]!);
        if (isGroupSelector(rest[0]!) || !found.length) throw new MachineError('unknown-resource', `"${rest[0]}" is not a known device`, { resource: rest[0] });
        out(save(db, found, owner(), io()));
        return 0;
      }
      case 'adopt': {
        if (rest.length !== 1) throw new Error('adopt needs one device');
        out({ leases: [adopt(db, withDevices(rest), owner(), rest[0]!, deps)] });
        return 0;
      }
      case 'env': {
        if (values.format !== 'json' && values.format !== 'sh') throw new Error('--format must be json or sh');
        const o = owner(true);
        const inv = withHeld(o);
        const e = ownerEnv(db, inv, o);
        warnShared(e, inv);
        if (values.format === 'sh') {
          for (const w of warnings) console.error(w);
          const unshown = holdings(db, o).filter((h) => !inv.devices.some((d) => deviceKeys(d).includes(h.key ?? h.resource)));
          const names = unshown.flatMap((h) => (h.key ? namesIn(process.env, h.key) : namesOf(inv, bootRows(db), h.resource)));
          console.log(envSh(e, process.env, names.filter((n) => !heldByOther(db, o, process.env[`DIBS_DEVICE_${upper(n)}`] ?? ''))));
        } else out({ ...e, ...(warnings.length && { warnings }) });
        return 0;
      }
      case 'reap':
        out({ shutdown: reapIdle(true) });
        return 0;
      case 'run': {
        const takes = values.take ?? [];
        if (!values.pool && takes.length === 0) throw new Error('run needs --pool <name> or --take <selector>');
        const call = thisProcess();
        // Without --take there is no lease, and the owner only labels the pool slot, which lives by its pid. Such a run does
        // not stop for want of a default owner; a bad --run or --checkout still does.
        const labelOnly = takes.length === 0 && values.run === undefined && values.checkout === undefined && !values.human;
        // A run whose script has ended owns its leases itself: it gives them back at its end, and only its command's own calls share that owner.
        let o: Owner;
        try {
          o = owner();
        } catch (e) {
          if (!labelOnly && !(e instanceof CallerEnded)) throw e;
          o = { type: 'process', id: call };
        }
        let leases: Lease[] = [];
        let own: Lease[] = [];
        const hooks = takes.length === 0 ? {} : {
          setup: async () => {
            const inv = withDevices(takes);
            const p = newPlan(call);
            const attempt = () => {
              p.targets.length = p.created.length = 0;
              reapDue();
              return take(db, inv, o, takes, values.note ?? null, deps, p);
            };
            // The devices of the owner that would get no variable for the command, since `known` does not have them. Each is looked up
            // once: a platform that failed, or a phone that was unplugged, is not asked about it again.
            let known = inv;
            const looked = new Set<string>();
            let printed = 0;
            const unknown = () => heldBy(o).filter((r) => !looked.has(r) && !known.devices.some((d) => deviceKeys(d).includes(r)));
            const look = () => {
              const held = unknown();
              for (const r of held) looked.add(r);
              const mine = heldBy(o);
              // What is known stays, whatever this look answers, and the run goes on without what it does not find. This look reads
              // inventory.yaml again, which can have moved an id since the start: when the owner holds the device that had it, that one keeps
              // the id and the other goes by its udid, AVD name or serial.
              const kept = new Set(known.devices.filter((d) => deviceKeys(d).some((k) => mine.includes(k))).map((d) => d.id));
              const more = withDevices(held, []).devices
                .filter((d) => !known.devices.some((x) => deviceKeys(x).includes(recordKey(d))))
                .map((d) => (kept.has(d.id) ? { ...d, id: recordKey(d) } : d));
              known = { ...known, devices: [...known.devices, ...more] };
              for (const w of warnings.slice(printed)) console.error(w);
              printed = warnings.length; // they stay in the list: the error of a device that is not found names them
            };
            // Before the take: a look lasts seconds, in which a signal ends dibs, and the check below holds the write lock.
            look();
            catchSignals(stop); // from the take on, a signal must give back what this run has leased
            const taken = await takeUntilStop(attempt, wait);
            // bootPlanned gives back by itself what a failed boot leased, and only what no other call still uses.
            leases = taken; // for the teardown, also if the registry stays locked at the check after the boots
            for (const w of capWarnings(p.uncounted)) console.error(w);
            const held = await bootPlanned(p, taken, () => {
              own = startRun(db, leases, call);
              return ownerEnv(db, known, o); // read with the check, or a give in between leaves the command without its variables
            }, async () => {
              // The owner can have taken more in another shell while this run waited, took or booted.
              for (await signalsSeen(); !stop.signal.aborted && unknown().length; await signalsSeen()) look();
            });
            warnShared(held, inv);
            return { ...Object.fromEntries(envVars(held)), ...runEnv(call, o, deps.runs) };
          },
          spawned: (pid: number, startTime: () => string) => {
            // Only the sweep of a process owner reads this, and only after a SIGKILL of this dibs: no reason to end the command over it.
            if (o.type !== 'process') return;
            try {
              // Noted before ps is asked: a dibs killed while ps runs must leave the group on record. A sandbox that blocks ps leaves it
              // known by its id alone.
              noteCommand(db, leases, call, processOwnerId(pid, ''));
              const start = startTime();
              if (start) noteCommand(db, leases, call, processOwnerId(pid, start));
            } catch (e) {
              console.error(`dibs: a kill of this dibs could free its lease while the command still runs: ${(e as Error).message}`);
            }
          },
          // Only a device dibs booted is shut down.
          teardown: async () => {
            if (leases.length === 0) return;
            // A give too: the command has run, and its exit code must not be lost to one wait for the lock.
            const claimed = again(() => {
              const known = withStarts(db, deps);
              return tx(db, () => afterGive(db, endRun(db, leases, own, call, known), values['keep-booted'], deps.now()));
            });
            if (claimed.length) shutdownRows(db, claimed, io(), deps.now());
          },
        };
        return await runInPool(db, inventory(), values.pool ?? null, o, rest, timeout, hooks);
      }
      case 'list':
        out({ leases: list(db, deps), pools: slots(db) });
        return 0;
      case 'devices':
        {
          const inv = discovered(inventory(), null);
          out({ devices: devices(db, inv, deps), warnings });
        }
        return 0;
      case 'doctor': {
        // A discovery probe that fails is a finding, as a failing booted probe is.
        const discovery: MachineError[] = [];
        const report = doctor(db, withDevices(null, discovery), deps, values.fix);
        try {
          const simctl = (args: string[]) => runTool('simctl', 'xcrun', ['simctl', ...args], [0], 10_000, probeDeadline());
          for (const { finding, remove } of simulatorHygiene(simctl)) {
            if (!values[finding.kind === 'unavailable-simulator' ? 'delete-unavailable' : 'delete-stale-runtimes']) {
              report.findings.push(finding);
              continue;
            }
            report.deleted ??= [];
            try {
              simctl(remove);
              report.deleted.push({ kind: finding.kind, id: finding.resource });
            } catch (e) {
              if (!(e instanceof MachineError)) throw e;
              report.findings.push({ ...finding, message: `${finding.message}, but this time the delete failed: ${e.message}` });
            }
          }
        } catch (e) {
          // A Mac without Xcode has no simulators to check; any other failed probe is a finding like the others.
          if (!(e instanceof MachineError) || e.code !== 'probe-failed') throw e;
          if ((e.detail as { kind?: string } | undefined)?.kind !== 'missing') report.findings.push({ kind: 'probe-failed', message: e.message, detail: e.detail });
        }
        for (const e of discovery) report.findings.push({ kind: 'probe-failed', message: e.message, detail: e.detail });
        report.findings.push(...staleSkills().map((target) => ({
          kind: 'stale-skill' as const, message: `the agent skill in ${target} differs from the one this dibs ships; dibs skill install refreshes it`, detail: { target },
        })));
        // A field beside the findings: a newer release is not a fault of this Mac, so it leaves the exit code alone.
        out({ ...report, update: updateStatus(home) });
        return report.findings.length ? EXIT['doctor-findings'] : 0;
      }
      case 'prune':
        out({ leases: prune(db, deps) });
        return 0;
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
// Not after dibs update: the answer to `off` must not be followed by a request.
if (process.argv[2] !== 'update') afterCommand(absolute(homeDir()), process.exitCode === 0);
