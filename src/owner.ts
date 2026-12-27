import { execFileSync } from 'node:child_process';
import { realpathSync, existsSync, statSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';

export type OwnerType = 'process' | 'checkout' | 'run' | 'human';
export type Owner = { type: OwnerType; id: string };

export const exists = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ESRCH') return false;
    return true; // EPERM: it exists, owned by another user
  }
};

// Whether a checkout is still there. Only a missing path says it is not: any other error, such as a caller that may not look into a
// parent folder, would delete a live lease if it counted. A detached volume answers like a removed folder, so a path under
// /Volumes counts as removed only while its volume is mounted.
export function pathExists(path: string, volumes = '/Volumes'): boolean {
  const missing = (p: string): boolean => {
    try {
      statSync(p);
      return false;
    } catch (e) {
      const { code } = e as NodeJS.ErrnoException;
      return code === 'ENOENT' || code === 'ENOTDIR';
    }
  };
  if (!missing(path)) return true;
  const [name] = path.startsWith(`${volumes}/`) ? path.slice(volumes.length + 1).split('/') : [];
  return !!name && missing(`${volumes}/${name}`);
}

// The folder where the volume that holds path is mounted; null when path cannot be read. A volume is told by its device number: one that is
// detached can leave its folder behind, which is then part of the volume around it.
export function mountPoint(path: string): string | null {
  try {
    const { dev } = statSync(path);
    let at = path;
    while (at !== dirname(at) && statSync(dirname(at)).dev === dev) at = dirname(at);
    return at;
  } catch {
    return null;
  }
}

// ps prints the start time to the second; with the pid it names one process for good, because a reused pid starts later.
// null means "no such process", and only kill(pid, 0) saying ESRCH proves that: a ps that cannot see a pid (a sandboxed
// caller) prints nothing too, and calling that owner dead would delete a live lease. Any other failure throws.
// TZ=UTC because lstart is printed in the caller's time zone, and two callers must read one string.
// ps is asked here, once for all `pids`; the answer starts no program, so it can be read under the registry lock.
export function processStarts(pids: number[], limitMs = 5_000): (pid: number) => string | null {
  const starts = new Map<number, string>();
  let why = 'ps printed nothing';
  const live = [...new Set(pids)].filter(exists);
  if (live.length) {
    try {
      const out = execFileSync('ps', ['-o', 'pid=', '-o', 'lstart=', '-p', live.join()], {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
        timeout: limitMs,
        env: { ...process.env, LC_ALL: 'C', TZ: 'UTC' },
      });
      for (const [, pid, start] of out.matchAll(/^ *(\d+) +(\S.*?) *$/gm)) starts.set(Number(pid), start!.replace(/\s+/g, ' '));
    } catch (e) {
      why = (e as Error).message;
    }
  }
  return (pid) => {
    if (!exists(pid)) return null;
    const start = starts.get(pid);
    if (start) return start;
    throw new Error(`cannot read the start time of process ${pid}: ${why}`);
  };
}
export const processStart = (pid: number, limitMs?: number): string | null => processStarts([pid], limitMs)(pid);

export const processOwnerId = (pid: number, start: string): string => `${pid}:${start}`;

export function parseProcessOwner(id: string): { pid: number; start: string } | null {
  const i = id.indexOf(':');
  const pid = Number(id.slice(0, i));
  return i > 0 && Number.isInteger(pid) ? { pid, start: id.slice(i + 1) } : null;
}

// The one name of a folder that exists: symlinks resolved and, unlike plain realpathSync, in the letter case of the disk. On a disk that
// ignores case, every spelling opens the same folder and must name the same owner.
const trueName = realpathSync.native;

// Top of the git worktree that contains dir (a linked worktree gives its own root), under its true name; null outside git. A submodule is
// part of the checkout around it, at any depth: whoever works in the checkout also works in its submodules.
// Only git's own "no repository here" is null. Any other failure (a refused or broken repository, a hung or missing git)
// throws: the caller's leases may be the checkout's, and another owner would answer for them without a word.
export function gitRoot(dir: string, env = process.env): string | null {
  let outer: string | undefined;
  try {
    const [top, around] = execFileSync('git', ['rev-parse', '--show-toplevel', '--show-superproject-working-tree'], {
      cwd: dir,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      // No answer refuses the call, so the limit is only for a hung git: a loaded machine's git has taken over 5 s.
      timeout: 30_000,
      env: { ...env, LC_ALL: 'C' }, // the message is read below
    }).trim().split('\n');
    if (!around) return top ? trueName(top) : null;
    outer = around;
  } catch (e) {
    const err = e as NodeJS.ErrnoException & { stderr?: string };
    const said = err.stderr?.trim();
    // "not a git repository: <path>" without "(or any" is a worktree whose git folder is gone: a failure, not a plain folder.
    // On any line: git may print traces and warnings before it.
    if (said && /^fatal: not a git repository \(or any /m.test(said)) return null;
    const cause = err.code === 'ETIMEDOUT' ? 'git did not answer in 30 s' : err.code === 'ENOENT' ? 'git is not on PATH' : said || err.message;
    throw new Error(`cannot tell whether ${dir} is in a git worktree: ${cause}. Pass --run <id> or --checkout <path>.`);
  }
  // A git hook of the submodule has these set, and git would look there again instead of in the outer checkout.
  return gitRoot(outer, { ...env, GIT_DIR: undefined, GIT_WORK_TREE: undefined });
}

// realpath of a folder that may be gone: what is left of it is resolved, so that a removed worktree reached through a symlink
// (/tmp and /var on macOS) still names the owner its lease was stored under.
const realPath = (path: string): string => (existsSync(path) ? trueName(path) : join(realPath(dirname(path)), basename(path)));

export type OwnerFlags = { run?: string; checkout?: string; human?: boolean };

// The process that called dibs has ended, so it cannot own a lease.
export class CallerEnded extends Error {}

// Explicit flag first; otherwise the worktree root inside git; otherwise the owner of the `dibs run` around the call; otherwise
// the calling process. The caller of dibs is its parent: dibs itself is gone when the lease is read. mayBeGone is for calls that
// only read or give back: a removed worktree still has leases to return, but a new lease for a missing path would be swept by the
// next call.
export function resolveOwner(flags: OwnerFlags, cwd: string, ppid: number = process.ppid, mayBeGone = false, ofRun: () => Owner | null = () => null): Owner {
  // An empty value is most often an unset variable; taken as no flag, the call would act for the default owner.
  if (flags.run === '') throw new Error('--run is empty');
  if (flags.checkout === '') throw new Error('--checkout is empty');
  const given = [flags.run, flags.checkout, flags.human].filter((v) => v).length;
  if (given > 1) throw new Error('use one of --run, --checkout or --human');
  if (flags.run) return { type: 'run', id: flags.run };
  if (flags.checkout) {
    if (!mayBeGone && !existsSync(flags.checkout)) throw new Error(`--checkout ${flags.checkout} does not exist or cannot be read`);
    return { type: 'checkout', id: realPath(resolve(flags.checkout)) };
  }
  if (flags.human) return { type: 'human', id: 'human' };
  const root = gitRoot(cwd);
  if (root) return { type: 'checkout', id: root };
  const around = ofRun();
  if (around) return around;
  // launchd adopts a child whose parent has ended. It never ends, so its lease would not either, and all orphans would share it.
  if (ppid === 1) throw new CallerEnded('the process that called dibs has ended (the parent is now launchd). Pass --run <id>, or work inside a git worktree.');
  let start: string | null;
  try {
    // A loaded Mac can take longer than the default to run ps. Without an answer this call is refused, while a sweep only leaves
    // an owner alone.
    start = processStart(ppid, 30_000);
  } catch (e) {
    // A sandbox that blocks `ps` makes the process owner unreadable; --run needs nothing from the machine.
    throw new Error(`${(e as Error).message}. Pass --run <id>, or work inside a git worktree.`);
  }
  if (!start) throw new CallerEnded(`calling process ${ppid} is gone`);
  return { type: 'process', id: processOwnerId(ppid, start) };
}
