import { cpSync, lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, unlinkSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const SKILL_NAME = 'dibs';

// src/ and dist/ both sit one folder below the package root, where `skills/` ships.
const shippedSkill = fileURLToPath(new URL(`../skills/${SKILL_NAME}`, import.meta.url));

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
    if (exists && matches(dir, shipped)) return { target: dir, action: 'unchanged', backup: null };
    const keep = exists ? backup() : null;
    if (!o.dryRun) {
      if (keep) {
        mkdirSync(dirname(keep), { recursive: true, mode: 0o700 }); // may create the registry folder
        renameSync(dir, keep);
      }
      mkdirSync(dirname(dir), { recursive: true });
      // Copy beside the target and rename, so an agent never reads a half-written folder.
      const tmp = `${dir}.tmp-${process.pid}`;
      rmSync(tmp, { recursive: true, force: true });
      cpSync(shipped, tmp, { recursive: true });
      renameSync(tmp, dir);
    }
    return { target: dir, action: exists ? 'update' : 'install', backup: keep };
  });
}
