// When dibs looks for a newer release, and what it does with one by its mode: say it, or install it (selfupdate.ts). The network
// belongs to a detached copy of this file, except in `dibs update`, which a person waits for: after its answer a command reads
// files and at most switches to a release that is already downloaded. So no other command waits for GitHub and a sandbox without
// network changes no answer.
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { dropStore, install, latestRelease, lock, lockStore, readStore, settle, stage, waiting, writeStore, type Holders, type Pending, type Release, type Updated } from './selfupdate.ts';
import { installedSkills, shippedSkill } from './skill.ts';
import { isVersion, newer, ownVersion } from './store.ts';

const CHECK = '--check';
const HOUR = 3_600_000;
const DAY = 24 * HOUR;

export type Mode = 'auto' | 'notify' | 'off';
type State = { mode?: string; latest?: string; checked_at?: number; tried_at?: number; told?: { version: string; at: number } };

const stateFile = (home: string) => join(home, 'update.json');

// Null for a file that cannot be read as state: it may have said off, so nothing is asked or said until dibs update rewrites it.
function read(home: string): State | null {
  try {
    const s: unknown = JSON.parse(readFileSync(stateFile(home), 'utf8'));
    return s && typeof s === 'object' ? s : null;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'ENOENT' ? {} : null;
  }
}

// Every write goes through here: a finished check must not put back the mode that `dibs update off` has just replaced.
function change(home: string, edit: (s: State) => State | null): boolean {
  const release = lock(join(home, 'update.lock'), 1000);
  if (!release) return false;
  try {
    const next = edit(read(home) ?? {});
    if (!next) return false;
    const tmp = `${stateFile(home)}.${process.pid}`;
    writeFileSync(tmp, `${JSON.stringify(next, null, 2)}\n`, { mode: 0o600 });
    renameSync(tmp, stateFile(home));
    return true;
  } finally {
    release();
  }
}

// A time ahead of the clock counts as long ago, or a clock that was set back would stop the checks.
const olderThan = (at: number | undefined, age: number): boolean => at === undefined || Date.now() - at >= age || at > Date.now();

const modeOf = (s: State): Mode => (s.mode === 'off' || s.mode === 'auto' ? s.mode : 'notify');

// A new first or second number is how a release says that commands behave differently (CONTRIBUTING.md): only the third may grow
// without a person.
const changesCommands = (latest: string, own: string): boolean => latest.split('.').slice(0, 2).join() !== own.split('.').slice(0, 2).join();

export function setMode(home: string, mode: Mode): void {
  mkdirSync(home, { recursive: true, mode: 0o700 });
  if (!change(home, (s) => ({ ...s, mode }))) throw new Error(`could not write ${stateFile(home)}: another dibs holds it`);
  // What waits for the leases must not arrive after the person has turned it off.
  // A version that already runs stays noted: only its skill folders are left to do.
  const p = readStore<Pending>('pending.json');
  if (p?.home === home && newer(p.version, ownVersion()) && (mode === 'off' || (mode === 'notify' && p.by === 'auto'))) dropStore('pending.json');
}

export function updateStatus(home: string): { mode: Mode | null; current: string; latest: string | null; checked_at: string | null; waiting: string | null } {
  const s = read(home);
  return {
    mode: s && modeOf(s),
    current: ownVersion(),
    latest: isVersion(s?.latest) ? s.latest : null,
    checked_at: typeof s?.checked_at === 'number' ? new Date(s.checked_at).toISOString() : null,
    waiting: waiting(home)?.version ?? null,
  };
}

export type Answer = { mode: Mode | null; from: string; to: string; state: 'updated' | 'current' | 'waiting'; holders?: Holders };

// `dibs update`: installs the newest release now, also one that changes commands. While leases are held, it stays downloaded and
// the command that finds them gone switches to it.
export async function updateNow(home: string): Promise<Answer> {
  const from = ownVersion();
  if (from === '0.0.0-dev') throw new Error('this dibs is built from source: update it with git and npm run build');
  const s = read(home);
  const mode = s && modeOf(s);
  const unlock = lockStore(30_000);
  if (!unlock) throw new Error('another dibs is downloading or switching: try again in a minute');
  try {
    const latest = await latestRelease();
    if (!latest) throw new Error('the Homebrew formula of dibs on GitHub names no release: try again later');
    if (!newer(latest.version, from)) {
      // Also what an interrupted update left to do with the skill folders.
      settle({ version: from, by: 'person', home }, shippedSkill);
      return { mode, from, to: from, state: 'current' };
    }
    await stage(latest);
    const done = install({ version: latest.version, by: 'person', home });
    // This answer says it: no line of an earlier switch is owed after it.
    if (!('held' in done)) dropStore('updated.json');
    return 'held' in done ? { mode, from, to: latest.version, state: 'waiting', holders: done.held } : { mode, from, to: latest.version, state: 'updated' };
  } finally {
    unlock();
  }
}

// Switches to a release that waited for the leases. Kept in updated.json until a terminal has heard of it.
function finish(pending: Pending): void {
  const done = install(pending);
  if ('updated' in done) writeStore('updated.json', done.updated);
}

// Switches to a release that waited for the leases, or finishes the skill folders of one that runs already. The mode may have
// changed since the download: only what a person asked for, or what auto may still do.
function activate(home: string, mode: Mode): void {
  const own = ownVersion();
  const due = () => {
    const p = readStore<Pending>('pending.json');
    if (p?.home === home && p.version === own) return p;
    const w = waiting(home);
    return w && (w.by === 'person' || mode === 'auto') ? w : null;
  };
  if (!due()) return;
  const unlock = lockStore(0);
  if (!unlock) return;
  try {
    const p = due();
    if (p && p.version !== own) finish(p);
    else if (p) {
      const skill = settle(p, shippedSkill);
      if (p.from && p.from !== own) writeStore('updated.json', { from: p.from, to: own, skill });
    }
  } finally {
    unlock();
  }
}

function notice(latest: string, own: string, mode: Mode): string {
  const changes = changesCommands(latest, own);
  const what = `What changed: https://github.com/alexxbo/dibs/releases/tag/v${latest}`;
  // Only where the skill is installed is there one to update.
  const update = installedSkills().length ? 'To update dibs and its agent skill: dibs update' : 'To update dibs: dibs update';
  if (mode === 'auto') return ['', `dibs ${latest} is out and changes how some commands behave, so it waits for you.`, what, 'To install it: dibs update'].join('\n');
  return ['', `dibs ${latest} is out${changes ? ' and changes how some commands behave' : ''}, you have ${own}. ${update}`, what].join('\n');
}

const done = ({ from, to, skill }: Updated): string =>
  ['', `dibs${skill ? ' and its agent skill are' : ' is'} now ${to} (was ${from}).`, `What changed: https://github.com/alexxbo/dibs/releases/tag/v${to}`].join('\n');

// After the answer of a command. `say` is true only for one that exits 0: a caller that reads why one failed gets nothing added.
export function afterCommand(home: string, say: boolean): void {
  try {
    // No home yet: a command that needs none, such as --help, does not create one for this. A build from source has no release
    // to compare with.
    if (!existsSync(home) || ownVersion() === '0.0.0-dev') return;
    const s = read(home);
    if (!s) return;
    // The variables stop this call from asking and from switching to what auto left waiting, not to what a person asked for.
    const mode = process.env.CI || process.env.DIBS_NO_UPDATE_CHECK ? 'off' : modeOf(s);
    try {
      // Also with off: what a person asked dibs update for since then still arrives.
      activate(home, mode);
    } catch {
      // Such as a sandbox that cannot write the store: a later command switches.
    }
    const terminal = say && process.stderr.isTTY;
    const updated = terminal ? readStore<Updated>('updated.json') : null;
    if (updated) {
      dropStore('updated.json');
      console.error(done(updated));
    }
    if (mode === 'off') return;
    const own = ownVersion();
    const due = (x: State) => olderThan(x.checked_at, DAY) && olderThan(x.tried_at, HOUR);
    // The attempt is written before the process starts: a home that cannot be written starts none, and calls side by side start one.
    if (due(s) && change(home, (x) => (x.mode !== 'off' && due(x) ? { ...x, tried_at: Date.now() } : null))) {
      const child = spawn(process.execPath, [import.meta.filename, CHECK, home], { detached: true, stdio: 'ignore', cwd: '/' });
      // A start that fails, such as after an upgrade removed this Node, is reported later than this try covers, and would end an
      // answered command with exit 1.
      child.on('error', () => {});
      child.unref();
    }
    // The switch above is news enough for one command.
    if (!terminal || updated) return;
    const { latest } = s;
    // In auto mode a fix installs itself: only a release that waits for a person is news. One that already waits for the leases is
    // not, either.
    if (!isVersion(latest) || !newer(latest, own) || (mode === 'auto' && !changesCommands(latest, own)) || waiting(home)?.version === latest) return;
    const unsaid = (x: State) => x.told?.version !== latest || olderThan(x.told.at, DAY);
    if (unsaid(s) && change(home, (x) => (unsaid(x) ? { ...x, told: { version: latest, at: Date.now() } } : null))) console.error(notice(latest, own, mode));
  } catch {
    // The command has answered: nothing about updates may change its exit code or add an error.
  }
}

// When this computer first saw the release, in the store so that a sandboxed agent cannot age it. A time ahead of the clock
// starts the wait again.
function firstSeen({ version, sha256 }: Release): number {
  // A release replaced under its version is a new one: its day starts again.
  const seen = readStore<Release & { at: number }>('seen.json');
  if (seen?.version === version && seen.sha256 === sha256 && seen.at <= Date.now()) return seen.at;
  const at = Date.now();
  writeStore('seen.json', { version, sha256, at });
  return at;
}

// Auto installs a fix that has been out for a day, so that a bad release can be replaced before it arrives. False, or an error:
// the install that is due has not happened, and the check is to be tried again.
async function autoUpdate(home: string, latest: Release): Promise<boolean> {
  const auto = () => read(home)?.mode === 'auto';
  let seenAt: number;
  try {
    seenAt = firstSeen(latest);
  } catch (e) {
    // A store that cannot be written leaves only the automatic install out.
    if (auto()) throw e;
    return true;
  }
  const own = ownVersion();
  const young = Date.now() - seenAt < DAY;
  // A newer release, or other content under the same version, replaces what auto had downloaded and could not switch to.
  const pending = readStore<Pending>('pending.json');
  if (pending?.by === 'auto' && newer(pending.version, own) && (pending.version !== latest.version || young)) dropStore('pending.json');
  if (!auto() || !newer(latest.version, own) || changesCommands(latest.version, own) || young) return true;
  const unlock = lockStore(0);
  if (!unlock) return false;
  try {
    await stage(latest);
    // `dibs update off` or notify can have answered during the download.
    if (!auto()) return true;
    const asked = waiting(home)?.by === 'person';
    finish({ version: latest.version, by: asked ? 'person' : 'auto', home });
    return true;
  } finally {
    unlock();
  }
}

// The detached process. Its stdio goes nowhere, so a failure just ends it: `tried_at` spaces the next attempt by an hour, and
// `checked_at` is written only once nothing is left to do for a day.
async function check(home: string): Promise<void> {
  // One at a time, for the case of a request that outlives the hour, as on a Mac that went to sleep.
  const release = lock(join(home, 'update-check.lock'), 0);
  if (!release) return;
  try {
    // `dibs update off` can have answered since the command that started this process.
    const s = read(home);
    if (!s || s.mode === 'off') return;
    const latest = await latestRelease();
    if (!latest) return;
    change(home, (s) => ({ ...s, latest: latest.version }));
    // checked_at comes after the first sight of the release: the check a day after this one must find the day over.
    if (await autoUpdate(home, latest)) change(home, (s) => ({ ...s, checked_at: Date.now() }));
  } finally {
    release();
  }
}

if (process.argv[1] === import.meta.filename && process.argv[2] === CHECK) await check(process.argv[3] ?? join(homedir(), '.machine'));
