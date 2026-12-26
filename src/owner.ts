import { execFileSync } from 'node:child_process';
import { realpathSync, existsSync, statSync } from 'node:fs';
import { resolve } from 'node:path';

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

// ps prints the start time to the second; with the pid it names one process for good, because a reused pid starts later.
// null means "no such process", and only kill(pid, 0) saying ESRCH proves that: a ps that cannot see a pid (a sandboxed
// caller) prints nothing too, and calling that owner dead would delete a live lease. Any other failure throws.
// TZ=UTC because lstart is printed in the caller's time zone, and two callers must read one string.
export function processStart(pid: number): string | null {
  if (!exists(pid)) return null;
  try {
    const out = execFileSync('ps', ['-o', 'lstart=', '-p', String(pid)], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: 5_000,
      env: { ...process.env, LC_ALL: 'C', TZ: 'UTC' },
    }).trim();
    if (out) return out.replace(/\s+/g, ' ');
  } catch (e) {
    if (!exists(pid)) return null; // it ended while ps ran
    throw new Error(`cannot read the start time of process ${pid}: ${(e as Error).message}`);
  }
  if (!exists(pid)) return null;
  throw new Error(`cannot read the start time of process ${pid}: ps printed nothing`);
}

export const processOwnerId = (pid: number, start: string): string => `${pid}:${start}`;

export function parseProcessOwner(id: string): { pid: number; start: string } | null {
  const i = id.indexOf(':');
  const pid = Number(id.slice(0, i));
  return i > 0 && Number.isInteger(pid) ? { pid, start: id.slice(i + 1) } : null;
}

// Top of the git worktree that contains dir (a linked worktree gives its own root), symlinks resolved; null outside git.
export function gitRoot(dir: string): string | null {
  try {
    const top = execFileSync('git', ['rev-parse', '--show-toplevel'], {
      cwd: dir,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 5_000,
    }).trim();
    return top ? realpathSync(top) : null;
  } catch {
    return null; // not a repository, or no git: the caller falls back to the process
  }
}

export type OwnerFlags = { run?: string; checkout?: string; human?: boolean };

// Explicit flag first; otherwise the worktree root inside git; otherwise the calling process. The caller of dibs is its
// parent: dibs itself is gone when the lease is read.
export function resolveOwner(flags: OwnerFlags, cwd: string, ppid: number = process.ppid): Owner {
  const given = [flags.run, flags.checkout, flags.human].filter((v) => v).length;
  if (given > 1) throw new Error('use one of --run, --checkout or --human');
  if (flags.run) return { type: 'run', id: flags.run };
  if (flags.checkout) return { type: 'checkout', id: existsSync(flags.checkout) ? realpathSync(flags.checkout) : resolve(flags.checkout) };
  if (flags.human) return { type: 'human', id: 'human' };
  const root = gitRoot(cwd);
  if (root) return { type: 'checkout', id: root };
  let start: string | null;
  try {
    start = processStart(ppid);
  } catch (e) {
    // A sandbox that blocks `ps` makes the process owner unreadable; --run needs nothing from the machine.
    throw new Error(`${(e as Error).message}. Pass --run <id>, or work inside a git worktree.`);
  }
  if (!start) throw new Error(`calling process ${ppid} is gone`);
  return { type: 'process', id: processOwnerId(ppid, start) };
}
