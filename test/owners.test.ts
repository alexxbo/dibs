import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { dirname, join } from 'node:path';
import { gitRoot, processStart, resolveOwner } from '../src/owner.ts';
import { cli, cliHome, cliPath, expectExit, json, scratch, stubTools } from './helpers.ts';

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

// A checkout with a submodule, which has a submodule of its own. Git refuses submodules from a local path unless told otherwise.
function repoWithSubmodules() {
  const add = (root: string, from: string, path: string) => {
    git(root, '-c', 'protocol.file.allow=always', 'submodule', 'add', '-q', from, path);
    git(root, 'commit', '-q', '-m', `add ${path}`);
  };
  const [app, lib, deep] = [repo(), repo(), repo()];
  add(lib, deep, 'inner/deep');
  add(app, lib, 'vendor/lib');
  git(app, '-c', 'protocol.file.allow=always', 'submodule', 'update', '-q', '--init', '--recursive');
  return { app, lib: join(app, 'vendor', 'lib'), deep: join(app, 'vendor', 'lib', 'inner', 'deep') };
}

// Source: audit finding leases-13: a give in a submodule gave nothing back, and a take there was busy against the agent's own lease.
test('CLI: a submodule at any depth acts for the checkout around it, also from a git hook', async () => {
  const home = cliHome();
  const { app, lib, deep } = repoWithSubmodules();
  for (const cwd of [lib, deep]) {
    expectExit(await cli(home, ['take', 'phone'], { cwd: app }), 0);
    const given = await cli(home, ['give'], { cwd });
    expectExit(given, 0);
    assert.deepEqual(json(given).leases.map((l: { resource: string; owner_id: string }) => [l.resource, l.owner_id]), [['phone', app]]);
  }

  // Git runs the hooks of a submodule with GIT_DIR set to that submodule.
  const hooks = scratch('dibs hooks ');
  writeFileSync(join(hooks, 'pre-commit'), `#!/bin/sh\ntest -n "$GIT_DIR" && exec "${process.execPath}" --disable-warning=ExperimentalWarning "${cliPath}" take phone\n`, { mode: 0o755 });
  const env = { ...process.env, ...stubTools({}).env, DIBS_HOME: home, MACHINE_HOME: home, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' };
  execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', `core.hooksPath=${hooks}`, 'commit', '-q', '--allow-empty', '-m', 'x'], { cwd: deep, env, stdio: 'pipe' });
  assert.deepEqual(json(await cli(home, ['list'])).leases.map((l: { owner_id: string }) => l.owner_id), [app]);
});

test('a separate repository or a linked worktree inside a checkout is its own owner, also with submodules', () => {
  const { app } = repoWithSubmodules();
  const own = join(app, 'tools', 'own');
  mkdirSync(own, { recursive: true });
  git(own, 'init', '-q');
  assert.equal(gitRoot(own), own);
  const wt = join(app, '.worktrees', 'feature');
  git(app, 'worktree', 'add', '-q', '-b', 'feature', wt);
  git(wt, '-c', 'protocol.file.allow=always', 'submodule', 'update', '-q', '--init');
  assert.equal(gitRoot(wt), wt);
  assert.equal(gitRoot(join(wt, 'vendor', 'lib')), wt);
});

// Source: audit finding leases-5: a take with --checkout .../Repo and a give with .../repo were two owners of one folder.
test('CLI: --checkout in another letter case names the same owner', async (t) => {
  const root = join(realpathSync(scratch('dibs case ')), 'Work Tree');
  mkdirSync(root);
  git(root, 'init', '-q');
  const typed = join(dirname(root), 'work tree');
  if (!existsSync(typed)) return t.skip('this disk tells letter cases apart: the two spellings are two folders');
  const home = cliHome();
  const taken = await cli(home, ['take', 'phone', '--checkout', typed]);
  expectExit(taken, 0);
  assert.equal(json(taken).leases[0].owner_id, root);
  for (const args of [['give', '--checkout', root], ['give', '--checkout', typed], ['give']]) {
    expectExit(await cli(home, ['take', 'phone', '--checkout', args.includes(typed) ? root : typed]), 0);
    const given = await cli(home, args, { cwd: root });
    expectExit(given, 0);
    assert.deepEqual(json(given).leases.map((l: { resource: string }) => l.resource), ['phone'], args.join(' '));
  }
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

// Source: audit review note: a loaded Mac answers ps slowly, and the default owner must not be refused for that.
test('CLI: outside git a take gets its process owner from a ps that answers after 6 s', async () => {
  const bin = scratch('dibs slow ps ');
  writeFileSync(join(bin, 'ps'), '#!/bin/sh\nsleep 6\nexec /bin/ps "$@"\n');
  chmodSync(join(bin, 'ps'), 0o755);
  const r = await cli(cliHome(), ['take', 'phone'], { cwd: scratch('dibs plain '), env: { PATH: `${bin}:/usr/bin:/bin` } });
  expectExit(r, 0);
  assert.match(json(r).leases[0].owner_id, new RegExp(`^${process.pid}:`));
});
