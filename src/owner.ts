import { execFileSync } from 'node:child_process';
import { realpathSync, existsSync } from 'node:fs';
import { resolve } from 'node:path';

export type OwnerType = 'process' | 'checkout' | 'run' | 'human';
export type Owner = { type: OwnerType; id: string };

// ps prints the start time to the second; with the pid it names one process for good, because a reused pid starts later.
// null means "no such process". Any other failure throws: an owner that cannot be checked is never called dead.
export function processStart(pid: number): string | null {
  try {
    const out = execFileSync('ps', ['-o', 'lstart=', '-p', String(pid)], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: 5_000,
      env: { ...process.env, LC_ALL: 'C' },
    }).trim();
    return out.replace(/\s+/g, ' ') || null;
  } catch (e) {
    const err = e as NodeJS.ErrnoException & { status?: number; stdout?: string };
    if (err.status === 1 && !String(err.stdout ?? '').trim()) return null;
    throw new Error(`cannot read the start time of process ${pid}: ${err.message}`);
  }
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
  const start = processStart(ppid);
  if (!start) throw new Error(`calling process ${ppid} is gone`);
  return { type: 'process', id: processOwnerId(ppid, start) };
}
