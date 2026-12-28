// Tells a person that a newer dibs is out. A command reads only update.json; the network belongs to a detached copy of this
// file, so no command waits for GitHub and a sandbox without network changes no answer.
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { installedSkills } from './skill.ts';

// The file Homebrew installs from, so dibs never announces a version that brew does not have.
const FORMULA = 'https://raw.githubusercontent.com/alexxbo/homebrew-tap/main/Formula/dibs.rb';
const RELEASE_URL = /^ {2}url "https:\/\/github\.com\/alexxbo\/dibs\/releases\/download\/v(\d+\.\d+\.\d+)\/dibs-cli-\1\.tgz"$/m;
const CHECK = '--check';
const HOUR = 3_600_000;
const DAY = 24 * HOUR;

export type Mode = 'notify' | 'off';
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

// A lock that the kernel drops with its process, so a killed check leaves nothing to clean up. Null: another process holds it.
function lock(file: string, waitMs: number): (() => void) | null {
  const db = new DatabaseSync(file);
  try {
    db.exec(`PRAGMA busy_timeout = ${waitMs}`);
    db.exec('BEGIN EXCLUSIVE');
    return () => db.close();
  } catch {
    db.close();
    return null;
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

const isVersion = (v: unknown): v is string => typeof v === 'string' && /^\d+\.\d+\.\d+$/.test(v);

// src/ and dist/ both sit one folder below package.json.
export const ownVersion = (): string => JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version;

function newer(latest: string, own: string): boolean {
  const [a, b] = [latest, own.split('-')[0]!].map((v) => v.split('.').map(Number));
  const i = a!.findIndex((n, at) => n !== b![at]);
  return i < 0 ? own.includes('-') : a![i]! > b![i]!;
}

// A build from source has no release to compare with.
const silenced = (): boolean => !!process.env.CI || !!process.env.DIBS_NO_UPDATE_CHECK || ownVersion() === '0.0.0-dev';

export function setMode(home: string, mode: Mode): void {
  mkdirSync(home, { recursive: true, mode: 0o700 });
  if (!change(home, (s) => ({ ...s, mode }))) throw new Error(`could not write ${stateFile(home)}: another dibs holds it`);
}

export function updateStatus(home: string): { mode: Mode | null; current: string; latest: string | null; checked_at: string | null } {
  const s = read(home);
  return {
    mode: s && (s.mode === 'off' ? 'off' : 'notify'),
    current: ownVersion(),
    latest: isVersion(s?.latest) ? s.latest : null,
    checked_at: typeof s?.checked_at === 'number' ? new Date(s.checked_at).toISOString() : null,
  };
}

// The package path tells who installed it: Homebrew keeps each version under Cellar/dibs.
function updateCommand(latest: string): string {
  const install = import.meta.filename.includes('/Cellar/dibs/')
    ? 'brew update && brew upgrade alexxbo/tap/dibs'
    : `npm install -g --allow-remote=all https://github.com/alexxbo/dibs/releases/download/v${latest}/dibs-cli-${latest}.tgz`;
  // Only where the skill is installed: the command would otherwise add it for someone who never asked for it.
  return installedSkills().length ? `${install} && dibs skill install` : install;
}

function notice(latest: string, own: string): string {
  // A new first or second number is how a release says that commands behave differently (CONTRIBUTING.md).
  const changes = latest.split('.').slice(0, 2).join() !== own.split('.').slice(0, 2).join();
  return [
    '',
    `dibs ${latest} is out${changes ? ' and changes how some commands behave' : ''}, you have ${own}. To update: ${updateCommand(latest)}`,
    `What changed: https://github.com/alexxbo/dibs/releases/tag/v${latest}`,
  ].join('\n');
}

// After the answer of a command. `say` is true only for one that exits 0: a caller that reads why one failed gets nothing added.
export function afterCommand(home: string, say: boolean): void {
  try {
    // No home yet: a command that needs none, such as --help, does not create one for this.
    if (!existsSync(home) || silenced()) return;
    const s = read(home);
    if (!s || s.mode === 'off') return;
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
    const { latest } = s;
    if (!say || !process.stderr.isTTY || !isVersion(latest) || !newer(latest, own)) return;
    const unsaid = (x: State) => x.told?.version !== latest || olderThan(x.told.at, DAY);
    if (unsaid(s) && change(home, (x) => (unsaid(x) ? { ...x, told: { version: latest, at: Date.now() } } : null))) console.error(notice(latest, own));
  } catch {
    // The command has answered: nothing about updates may change its exit code or add an error.
  }
}

// The detached process. Its stdio goes nowhere, so a failure just ends it and `tried_at` alone records the attempt.
async function check(home: string): Promise<void> {
  // One at a time, for the case of a request that outlives the hour, as on a Mac that went to sleep.
  const release = lock(join(home, 'update-check.lock'), 0);
  if (!release) return;
  try {
    // `dibs update off` can have answered since the command that started this process.
    const s = read(home);
    if (!s || s.mode === 'off') return;
    const res = await fetch(FORMULA, { headers: { 'user-agent': 'dibs' }, signal: AbortSignal.timeout(10_000) });
    const latest = res.ok ? RELEASE_URL.exec(await res.text())?.[1] : undefined;
    if (latest) change(home, (s) => ({ ...s, latest, checked_at: Date.now() }));
  } finally {
    release();
  }
}

if (process.argv[1] === import.meta.filename && process.argv[2] === CHECK) await check(process.argv[3] ?? join(homedir(), '.machine'));
