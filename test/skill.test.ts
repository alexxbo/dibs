import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { cli, errorJson, expectExit, json, scratch, stubTools } from './helpers.ts';

const shipped = fileURLToPath(new URL('../skills/dibs/SKILL.md', import.meta.url));
const run = (home: string, fakeHome: string, args: string[]) => cli(home, ['skill', ...args], { env: { HOME: fakeHome } });
const agents = (h: string) => join(h, '.agents', 'skills', 'dibs');
const claude = (h: string) => join(h, '.claude', 'skills', 'dibs');

// Source: the task goal, "SKILL.md, agentskills.io format": name equals the folder, a description, nothing else needed.
test('the shipped SKILL.md has agentskills.io frontmatter whose name is its folder name', () => {
  const text = readFileSync(shipped, 'utf8');
  const front = /^---\n([\s\S]*?)\n---\n/.exec(text)?.[1] ?? '';
  const field = (k: string) => new RegExp(`^${k}: (.+)$`, 'm').exec(front)?.[1];
  assert.equal(field('name'), 'dibs');
  assert.match(field('description') ?? '', /simulator/);
  assert.ok((field('description') ?? '').length <= 1024, 'agentskills.io caps the description at 1024 characters');
});

// Source: the task goal, what the skill tells an agent: take, use only returned ids, never create, give back,
// --run outside git, and the install line when the command is missing.
test('the skill carries each rule the goal names', () => {
  const t = readFileSync(shipped, 'utf8');
  for (const needle of ['dibs take', 'dibs env', 'dibs give', '--run <id>', 'Never boot, create', 'command -v dibs', 'brew install alexxbo/tap/dibs'])
    assert.ok(t.includes(needle), `missing: ${needle}`);
});

// Source: the task goal, "skill install writes the folder to ~/.agents/skills/<name> and ~/.claude/skills/<name>".
test('skill install writes both folders and a second install changes nothing', async () => {
  const [home, h] = [scratch(), scratch('dibs fake home ')];
  const first = await run(home, h, ['install']);
  expectExit(first, 0);
  assert.deepEqual(json(first).skill.map((a: { action: string }) => a.action), ['install', 'install']);
  for (const d of [agents(h), claude(h)]) assert.equal(readFileSync(join(d, 'SKILL.md'), 'utf8'), readFileSync(shipped, 'utf8'));
  assert.deepEqual(json(await run(home, h, ['install'])).skill.map((a: { action: string }) => a.action), ['unchanged', 'unchanged']);
  assert.deepEqual(readdirSync(join(h, '.agents', 'skills')), ['dibs'], 'no temp folder is left');
});

// Source: the task goal, "with a backup": a folder of that name the developer edited must survive.
test('skill install moves a different folder to a backup before it writes', async () => {
  const [home, h] = [scratch(), scratch('dibs fake home ')];
  mkdirSync(agents(h), { recursive: true });
  writeFileSync(join(agents(h), 'SKILL.md'), 'my own notes\n');
  const r = json(await run(home, h, ['install']));
  const backup = r.skill[0].backup as string;
  assert.equal(r.skill[0].action, 'update');
  assert.equal(readFileSync(join(backup, 'SKILL.md'), 'utf8'), 'my own notes\n');
  assert.ok(backup.startsWith(join(home, 'skill-backups')), 'outside every skills folder, so no agent loads it');
  assert.equal(r.skill[1].backup, null);
});

// Source: the task goal, "--dry-run".
test('skill install --dry-run and remove --dry-run change nothing and say what they would do', async () => {
  const [home, h] = [scratch(), scratch('dibs fake home ')];
  const dry = json(await run(home, h, ['install', '--dry-run']));
  assert.equal(dry.dry_run, true);
  assert.deepEqual(dry.skill.map((a: { action: string }) => a.action), ['install', 'install']);
  assert.equal(existsSync(join(h, '.agents')) || existsSync(join(h, '.claude')), false);
  await run(home, h, ['install']);
  const dryRemove = json(await run(home, h, ['remove', '--dry-run']));
  assert.deepEqual(dryRemove.skill.map((a: { action: string }) => a.action), ['remove', 'remove']);
  assert.ok(existsSync(agents(h)) && existsSync(claude(h)));
});

// Source: the task goal, "and removes both".
test('skill remove deletes both folders, keeps an edited one in a backup, and an absent skill is not an error', async () => {
  const [home, h] = [scratch(), scratch('dibs fake home ')];
  await run(home, h, ['install']);
  writeFileSync(join(claude(h), 'SKILL.md'), 'edited\n');
  const r = json(await run(home, h, ['remove']));
  assert.deepEqual(r.skill.map((a: { action: string }) => a.action), ['remove', 'remove']);
  assert.equal(existsSync(agents(h)) || existsSync(claude(h)), false);
  assert.equal(readFileSync(join(r.skill[1].backup, 'SKILL.md'), 'utf8'), 'edited\n');
  assert.equal(r.skill[0].backup, null, 'an unedited copy is deleted without a backup');
  const again = await run(home, h, ['remove']);
  expectExit(again, 0);
  assert.deepEqual(json(again).skill.map((a: { action: string }) => a.action), ['absent', 'absent']);
});

// Source: a developer may link one skill folder to the other; remove must unlink it, never delete the folder behind it.
test('skill remove unlinks a symlinked target and leaves the folder it points to', async () => {
  const [home, h] = [scratch(), scratch('dibs fake home ')];
  const elsewhere = join(scratch('dibs elsewhere '), 'dibs');
  mkdirSync(elsewhere);
  writeFileSync(join(elsewhere, 'SKILL.md'), 'kept\n');
  mkdirSync(join(h, '.claude', 'skills'), { recursive: true });
  symlinkSync(elsewhere, claude(h));
  await run(home, h, ['remove']);
  assert.throws(() => lstatSync(claude(h)));
  assert.equal(readFileSync(join(elsewhere, 'SKILL.md'), 'utf8'), 'kept\n');
});

test('skill without install or remove is a usage error', async () => {
  const r = await run(scratch(), scratch('dibs fake home '), ['bogus']);
  expectExit(r, 1);
  assert.match(errorJson(r).message, /install or remove/);
});

// Source: the task goal, factory ADR 0028: a sandbox that cannot write -wal and -shm beside leases.db must be named.
test('a registry folder the process cannot write fails with the sandbox rule, not a bare SQLite message', async () => {
  const home = scratch();
  expectExit(await cli(home, ['take', 'port', '--run', 'x']), 0);
  chmodSync(home, 0o555);
  try {
    const r = await cli(home, ['list']);
    expectExit(r, 1);
    assert.match(errorJson(r).message, /write access to the whole folder/);
  } finally {
    chmodSync(home, 0o755);
  }
});

// Source: the Claude Code sandbox run of this task: `ps` is denied there, so outside git the process owner cannot be
// read and the error must send the agent to --run, which the skill tells it to pass.
test('outside git, an unreadable process owner says to pass --run, and --run still works', async () => {
  const home = scratch();
  const bin = stubTools({}).bin; // lsof only: no ps, no git
  const r = await cli(home, ['take', 'port'], { env: { PATH: bin } });
  expectExit(r, 1);
  assert.match(errorJson(r).message, /Pass --run <id>/);
  expectExit(await cli(home, ['take', 'port', '--run', 'x'], { env: { PATH: bin } }), 0);
});
