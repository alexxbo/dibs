import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { gitRoot, processStart, resolveOwner } from '../src/owner.ts';
import { cli, cliHome, expectExit, json, scratch, stubTools } from './helpers.ts';

// The developer's global git config (signing, hooks) is left out: it would prompt for or fail the throwaway commits.
const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], {
    cwd,
    stdio: 'ignore',
    env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' },
  });

function repo() {
  const dir = scratch('dibs repo ');
  git(dir, 'init', '-q');
  git(dir, 'commit', '-q', '--allow-empty', '-m', 'first');
  return realpathSync(dir);
}

// Source: a developer whose git signs every commit and fails to sign must still get
// the scratch repositories these tests need.
test('scratch repositories commit whatever the global git config says', () => {
  const hostile = join(scratch('dibs gitcfg '), 'config');
  writeFileSync(hostile, '[commit]\n\tgpgsign = true\n[gpg]\n\tprogram = /usr/bin/false\n');
  const before = process.env.GIT_CONFIG_GLOBAL;
  process.env.GIT_CONFIG_GLOBAL = hostile;
  try {
    assert.doesNotThrow(() => repo());
  } finally {
    if (before === undefined) delete process.env.GIT_CONFIG_GLOBAL;
    else process.env.GIT_CONFIG_GLOBAL = before;
  }
});

// Source: "default owner becomes the realpath of the git worktree root inside git".
test('inside git the owner is the realpath of the worktree root, from a subfolder and through a symlink', () => {
  const root = repo();
  mkdirSync(join(root, 'a', 'b'), { recursive: true });
  const link = join(scratch('dibs link '), 'alias');
  symlinkSync(root, link);
  assert.deepEqual(resolveOwner({}, join(root, 'a', 'b')), { type: 'checkout', id: root });
  assert.deepEqual(resolveOwner({}, join(link, 'a')), { type: 'checkout', id: root });
});

test('a linked worktree is its own owner, not the main checkout', () => {
  const root = repo();
  const wt = join(scratch('dibs wt '), 'feature');
  git(root, 'worktree', 'add', '-q', '-b', 'feature', wt);
  assert.equal(gitRoot(wt), realpathSync(wt));
  assert.notEqual(gitRoot(wt), root);
});

// Source: "else the calling process identified by pid plus process start time".
test('outside git the owner is the calling process: pid and its start time', () => {
  const o = resolveOwner({}, scratch('dibs plain '), process.pid);
  assert.equal(o.type, 'process');
  assert.equal(o.id, `${process.pid}:${processStart(process.pid)}`);
  assert.match(o.id, /^\d+:\w{3} \w{3} +\d+ \d\d:\d\d:\d\d \d{4}$/);
});

test('processStart is null for a pid that does not exist', () => {
  assert.equal(processStart(999_999_999), null);
});

// Source: "human needs an explicit --human flag".
test('human, run and checkout need their flag, and only one owner flag is allowed', () => {
  const root = repo();
  assert.deepEqual(resolveOwner({ human: true }, root), { type: 'human', id: 'human' });
  assert.deepEqual(resolveOwner({ run: '9' }, root), { type: 'run', id: '9' });
  assert.deepEqual(resolveOwner({ checkout: root }, scratch()), { type: 'checkout', id: root });
  assert.throws(() => resolveOwner({ run: '9', human: true }, root), /one of/);
});

test('CLI: take in a git worktree leases to the checkout, in a plain folder to the calling process, with --human to the human', async () => {
  const home = cliHome();
  const root = repo();
  const a = await cli(home, ['take', 'phone'], { cwd: root });
  expectExit(a, 0);
  assert.deepEqual(json(a).leases.map((l: { owner_type: string; owner_id: string }) => [l.owner_type, l.owner_id]), [['checkout', root]]);

  const c = await cli(home, ['take', 'port'], { cwd: scratch('dibs plain '), env: stubTools({}).env });
  expectExit(c, 0);
  const lease = json(c).leases[0];
  assert.equal(lease.owner_type, 'process');
  assert.match(lease.owner_id, new RegExp(`^${process.pid}:`));

  const d = await cli(home, ['take', 'port', '--human'], { cwd: root, env: stubTools({}).env });
  expectExit(d, 0);
  assert.equal(json(d).leases[0].owner_type, 'human');
});

// Source: the sweep must never call a live owner dead.
test('processStart gives one string under any time zone', () => {
  const before = process.env.TZ;
  try {
    process.env.TZ = 'UTC';
    const utc = processStart(process.pid);
    process.env.TZ = 'Pacific/Kiritimati';
    assert.equal(processStart(process.pid), utc);
  } finally {
    if (before === undefined) delete process.env.TZ;
    else process.env.TZ = before;
  }
});

test('a pid that exists but whose start time ps cannot print is an error, never "gone"', () => {
  const bin = scratch('dibs ps ');
  const before = process.env.PATH;
  process.env.PATH = bin;
  try {
    for (const body of ['exit 1', 'exit 0']) { // a ps that fails, and one that sees nothing of the pid and prints nothing
      writeFileSync(join(bin, 'ps'), `#!/bin/sh\n${body}\n`);
      chmodSync(join(bin, 'ps'), 0o755);
      assert.throws(() => processStart(process.pid), /cannot read the start time/, body);
    }
    assert.equal(processStart(999_999_999), null);
  } finally {
    process.env.PATH = before;
  }
});
