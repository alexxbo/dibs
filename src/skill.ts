import { cpSync, lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import { exists } from './owner.ts';
import { store } from './store.ts';

const SKILL_NAME = 'dibs';

// src/ and dist/ both sit one folder below the package root, where `skills/` ships.
export const shippedSkill = fileURLToPath(new URL(`../skills/${SKILL_NAME}`, import.meta.url));

// Codex, Gemini CLI, OpenCode, Copilot and Cursor read ~/.agents/skills; Claude Code reads only ~/.claude/skills.
const targets = (home: string = homedir()) => [
  { label: 'agents', dir: join(home, '.agents', 'skills', SKILL_NAME) },
  { label: 'claude', dir: join(home, '.claude', 'skills', SKILL_NAME) },
];

export type SkillAction = { target: string; action: 'install' | 'update' | 'unchanged' | 'remove' | 'absent'; backup: string | null };

const tree = (dir: string, rel = ''): Map<string, string> => {
  const out = new Map<string, string>();
  for (const e of readdirSync(join(dir, rel), { withFileTypes: true })) {
    const r = join(rel, e.name);
    if (e.isDirectory()) for (const [k, v] of tree(dir, r)) out.set(k, v);
    else out.set(r, readFileSync(join(dir, r), 'utf8'));
  }
  return out;
};

const same = (a: string, b: string): boolean => {
  const x = tree(a);
  const y = tree(b);
  return x.size === y.size && [...x].every(([k, v]) => y.get(k) === v);
};

const present = (p: string): boolean => {
  try {
    lstatSync(p);
    return true;
  } catch {
    return false;
  }
};

// A folder that could not be read as a skill (a dangling link, a file) still counts as different from ours.
const matches = (target: string, shipped: string): boolean => {
  try {
    return statSync(target).isDirectory() && same(target, shipped);
  } catch {
    return false;
  }
};

// A link or a file in the place of the skill folder counts: the person put something there.
export const installedSkills = (): string[] => targets().map((t) => t.dir).filter(present);

// The installed folders that lack something of the shipped skill, as after an upgrade. A folder that does not exist was
// never installed. Extra files, such as Finder's .DS_Store, make no skill old.
export const staleSkills = (): string[] => installedSkills().filter((dir) => {
  try {
    const installed = tree(dir);
    return [...tree(shippedSkill)].some(([file, text]) => installed.get(file) !== text);
  } catch {
    return true;
  }
});

// The skill folders that releases before the record below wrote, by folderHash: 0.1.0, 0.2.x, 0.3.0 and 0.4.0 to 0.4.2.
const RELEASED = new Set([
  '8a1a99ef9c6b7c81056bab6c71c1fadfd13a08cfacd3b26d88dfd3c1b6afa0c5',
  '1b9d7dc8e6c9398578c1776b01334222beac42359ad4f920be7d8049b523b391',
  '5db575bc65884b1812bb7b51444e860b1a80449adfec7542794324ac701d45b2',
  '70dd0b3f1a12815f4c6d6683621c93f1a501201d0b3a4cf6be6e6033411efc7f',
]);

// The whole folder: every file by its path and text. Null when it cannot be only what dibs wrote: a link, or nothing to read.
// Finder's .DS_Store is nobody's edit.
export function folderHash(dir: string): string | null {
  try {
    if (!lstatSync(dir).isDirectory()) return null;
    const names = (readdirSync(dir, { recursive: true }) as string[]).filter((n) => !n.endsWith('.DS_Store')).sort();
    const hash = createHash('sha256');
    for (const name of names) {
      const stat = lstatSync(join(dir, name));
      if (stat.isDirectory()) continue;
      if (!stat.isFile()) return null;
      const text = readFileSync(join(dir, name));
      hash.update(`${name}\0${text.length}\0`).update(text);
    }
    return hash.digest('hex');
  } catch {
    return null;
  }
}

// What dibs wrote into each skill folder, by its path. In the store, which a sandboxed agent cannot write: an entry lets an
// update replace that folder.
const recordFile = () => join(store(), 'skills.json');
const records = (): Record<string, string> => {
  try {
    return JSON.parse(readFileSync(recordFile(), 'utf8'));
  } catch {
    return {};
  }
};
function record(dir: string, hash: string | null): void {
  const all = records();
  if (!hash || all[dir] === hash) return;
  try {
    mkdirSync(store(), { recursive: true, mode: 0o700 });
    const tmp = `${recordFile()}.tmp-${process.pid}`;
    writeFileSync(tmp, `${JSON.stringify({ ...all, [dir]: hash }, null, 2)}\n`, { mode: 0o600 });
    renameSync(tmp, recordFile());
  } catch {
    // Without the record a later update leaves this folder alone once a newer skill is out, and dibs doctor reports it.
  }
}

// An agent loads every folder here as a skill, so what a killed write left must not stay.
function sweepSkill(dir: string): void {
  const parent = dirname(dir);
  let names: string[];
  try {
    names = readdirSync(parent);
  } catch {
    return;
  }
  for (const name of names.filter((n) => /^dibs\.(tmp|old)-\d+$/.test(n))) {
    // The folder of a process that is still writing, such as a dibs skill install beside this update, is not left over.
    if (exists(Number(name.slice(name.indexOf('-') + 1)))) continue;
    // Killed between the two renames: the old folder is all there is.
    if (name.startsWith('dibs.old-') && !present(dir)) renameSync(join(parent, name), dir);
    else rmSync(join(parent, name), { recursive: true, force: true });
  }
}

// Copy beside the target and rename, so an agent never reads a half-written folder.
function copyBeside(shipped: string, dir: string): string {
  const tmp = `${dir}.tmp-${process.pid}`;
  rmSync(tmp, { recursive: true, force: true });
  cpSync(shipped, tmp, { recursive: true });
  return tmp;
}

// After a self-update: replaces each skill folder that still is what some dibs wrote there. An edited folder, a link and a
// folder that is not there stay as they are. `failed`: folders that could not be written, each on its own.
export function refreshSkills(shipped: string): { replaced: number; failed: number } {
  const next = folderHash(shipped);
  let replaced = 0;
  let failed = 0;
  for (const { dir } of targets()) {
    try {
      sweepSkill(dir);
      const now = folderHash(dir);
      if (!now || !next) continue;
      if (now !== next) {
        if (!RELEASED.has(now) && records()[dir] !== now) continue;
        const tmp = copyBeside(shipped, dir);
        const old = `${dir}.old-${process.pid}`;
        renameSync(dir, old);
        renameSync(tmp, dir);
        rmSync(old, { recursive: true, force: true });
        replaced++;
      }
      record(dir, next);
    } catch {
      // dibs doctor reports a folder that stays old.
      failed++;
    }
  }
  return { replaced, failed };
}

// Backups live beside the registry, not in a skills folder: an agent would load a second skill named dibs from there.
const backupPath = (backups: string, label: string, stamp: string): string => join(backups, `${stamp}-${label}`);

// What install or remove does to each target; with dryRun nothing on disk changes. A target that differs from the
// shipped folder is moved to a backup first, so edits and unrelated folders of that name are never lost.
export function skill(
  verb: 'install' | 'remove',
  o: { dryRun: boolean; backups: string },
): SkillAction[] {
  const shipped = shippedSkill;
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  return targets().map(({ label, dir }) => {
    const exists = present(dir);
    const backup = (): string => backupPath(o.backups, label, stamp);
    if (verb === 'remove') {
      if (!exists) return { target: dir, action: 'absent', backup: null };
      const isLink = lstatSync(dir).isSymbolicLink();
      const keep = !isLink && !matches(dir, shipped) ? backup() : null;
      if (!o.dryRun) {
        if (keep) {
          mkdirSync(dirname(keep), { recursive: true, mode: 0o700 }); // may create the registry folder
          renameSync(dir, keep);
        } else if (isLink) unlinkSync(dir);
        else rmSync(dir, { recursive: true });
      }
      return { target: dir, action: 'remove', backup: keep };
    }
    if (exists && matches(dir, shipped)) {
      if (!o.dryRun) record(dir, folderHash(dir));
      return { target: dir, action: 'unchanged', backup: null };
    }
    const keep = exists ? backup() : null;
    if (!o.dryRun) {
      if (keep) {
        mkdirSync(dirname(keep), { recursive: true, mode: 0o700 }); // may create the registry folder
        renameSync(dir, keep);
      }
      mkdirSync(dirname(dir), { recursive: true });
      renameSync(copyBeside(shipped, dir), dir);
      record(dir, folderHash(dir));
    }
    return { target: dir, action: exists ? 'update' : 'install', backup: keep };
  });
}
