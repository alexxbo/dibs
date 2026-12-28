import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gitRoot, resolveOwner } from '../src/owner.ts';
import { INVENTORY_YAML, cli, cliHome, cliPath, errorJson, expectExit, json, scratch, stubLifecycle, stubTools } from './helpers.ts';

const repo = () => {
  const dir = scratch('dibs repo ');
  execFileSync('git', ['init', '-q'], { cwd: dir, stdio: 'ignore' });
  return realpathSync(dir);
};
// Real git refusing the repository as another user's. No config of the machine is read: a safe.directory there (CI runners
// trust every folder) would lift the refusal.
const REFUSING_GIT = { GIT_TEST_ASSUME_DIFFERENT_OWNER: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' };
const held = async (home: string) => json(await cli(home, ['list'])).leases.map((l: { resource: string }) => l.resource);

// Source: audit finding leases-3: a dibs whose parent had ended was leased to launchd, for ever and shared.
test('outside git a parent of pid 1 is refused, inside git it does not matter', () => {
  assert.throws(() => resolveOwner({}, scratch('dibs plain '), 1), /has ended.*--run/);
  const root = repo();
  assert.deepEqual(resolveOwner({}, root, 1), { type: 'checkout', id: root });
});

// Source: audit findings leases-5, cli-5 and security-6: an empty value acted for the default owner.
test('CLI: an empty --run or --checkout is refused and releases nothing', async () => {
  const home = cliHome();
  const root = repo();
  expectExit(await cli(home, ['take', 'phone'], { cwd: root }), 0);
  for (const args of [['give', '--run', ''], ['give', '--checkout', ''], ['give', 'phone', '--force', '--run', ''], ['take', 'port', '--run', '']]) {
    const r = await cli(home, args, { cwd: root });
    expectExit(r, 1);
    assert.match(errorJson(r).message, /--(run|checkout) is empty/);
  }
  assert.deepEqual(await held(home), ['phone']);
});

// Source: audit findings cli-4 and docs-4: a lease for a missing path was dropped by the next call.
test('CLI: a --checkout that does not exist takes nothing, and a removed worktree can still be given back', async () => {
  const home = cliHome();
  // Reached through a symlink, so the path as typed is not the one the lease is stored under, whatever TMPDIR is.
  const link = join(scratch('dibs link '), 'link');
  symlinkSync(scratch('dibs gone '), link);
  const parent = join(link, 'parent');
  const gone = join(parent, 'wt');
  for (const args of [['take', 'phone'], ['adopt', 'phone'], ['save', 'phone'], ['run', '--take', 'phone', '--', 'true']]) {
    const [cmd, ...rest] = args;
    const r = await cli(home, [cmd!, '--checkout', gone, ...rest]);
    expectExit(r, 1);
    assert.match(errorJson(r).message, /does not exist/);
  }
  assert.deepEqual(await held(home), []);

  mkdirSync(gone, { recursive: true });
  expectExit(await cli(home, ['take', 'phone', '--checkout', gone]), 0);
  rmSync(parent, { recursive: true });
  assert.equal(json(await cli(home, ['env', '--checkout', gone])).devices[0].id, 'phone');
  const given = await cli(home, ['give', '--checkout', gone]);
  expectExit(given, 0);
  assert.equal(json(given).leases[0].resource, 'phone');
});

// Source: audit finding leases-4: a git that failed was read as "not in git", so give answered 0 and gave nothing back.
test('CLI: when git refuses the repository, take and give stop with its reason and the checkout keeps its lease', async () => {
  const home = cliHome();
  const root = repo();
  expectExit(await cli(home, ['take', 'phone'], { cwd: root }), 0);
  for (const args of [['give'], ['take', 'port']]) {
    const r = await cli(home, args, { cwd: root, env: REFUSING_GIT });
    expectExit(r, 1);
    assert.match(errorJson(r).message, /dubious ownership/);
  }
  assert.deepEqual(await held(home), ['phone']);
});

// Source: review of this change: a line git printed before its answer made a plain folder a failure.
test('git\'s "no repository" is understood after other lines on stderr', () => {
  const before = process.env.GIT_TRACE;
  try {
    process.env.GIT_TRACE = '1';
    assert.equal(gitRoot(scratch('dibs plain ')), null);
  } finally {
    if (before === undefined) delete process.env.GIT_TRACE;
    else process.env.GIT_TRACE = before;
  }
});

// Source: review of this change: a pool slot is no lease, so a run of a pool alone goes on where a default owner is refused.
test('CLI: run --pool without --take starts its command when git refuses the repository, and still refuses an empty --run', async () => {
  const home = cliHome(`${INVENTORY_YAML}pools: {build: 1}\n`);
  const env = REFUSING_GIT;
  const root = repo();
  expectExit(await cli(home, ['take', 'phone'], { cwd: root, env }), 1);
  const r = await cli(home, ['run', '--pool', 'build', '--', 'echo', 'built'], { cwd: root, env });
  expectExit(r, 0);
  assert.equal(r.stdout, 'built\n');
  expectExit(await cli(home, ['run', '--pool', 'build', '--run', '', '--', 'true'], { cwd: root, env }), 1);
});

// Source: audit finding leases-4 again: a git that is hung, missing or broken was read as "not in git" too.
test('a git that is hung, missing or points at a removed git folder is an error that names the cause, a slow one is not', () => {
  const plain = scratch('dibs plain ');
  assert.equal(gitRoot(plain), null);

  const broken = scratch('dibs broken ');
  writeFileSync(join(broken, '.git'), `gitdir: ${join(broken, 'removed')}\n`);
  // git's wording before 2.56.0, then the one since.
  assert.throws(() => gitRoot(broken), /fatal: (not a git repository|gitfile does not point to a valid repository): /);

  const bin = scratch('dibs git ');
  const before = process.env.PATH;
  try {
    process.env.PATH = bin;
    assert.throws(() => gitRoot(plain), /git is not on PATH/);
    // A loaded machine's git took over 5 s: a slow answer is still the answer.
    writeFileSync(join(bin, 'git'), `#!/bin/sh\n/bin/sleep 6\necho '${plain}'\n`);
    chmodSync(join(bin, 'git'), 0o755);
    assert.equal(gitRoot(plain), realpathSync(plain));
    writeFileSync(join(bin, 'git'), '#!/bin/sh\nexec /bin/sleep 40\n');
    assert.throws(() => gitRoot(plain), /did not answer in 30 s/);
  } finally {
    process.env.PATH = before;
  }
});

// Source: audit findings leases-2 and docs-2: outside git the documented project script read an empty simulator id.
const fixture = (name: string) => readFileSync(new URL(`./fixtures/${name}`, import.meta.url), 'utf8');
const projectScript = () => {
  const page = readFileSync(fileURLToPath(new URL('../docs/agents.md', import.meta.url)), 'utf8');
  return page.split('```sh\n').find((b) => b.startsWith('if command -v dibs'))!.split('\n```')[0]!;
};
for (const shell of ['/bin/sh', '/bin/bash', '/bin/zsh']) {
  test(`the documented project script, outside git under ${shell}, reads the leased simulator and gives it back`, async () => {
    const script = projectScript();
    assert.ok(existsSync(shell));
    const tools = stubLifecycle({
      simctl: JSON.parse(fixture('simctl-list.json')),
      capabilities: JSON.parse(fixture('capabilities.json')),
      xctrace: fixture('xctrace-devices.txt'),
      avds: [],
    });
    writeFileSync(join(tools.bin, 'dibs'), `#!/bin/sh\nexec "${process.execPath}" --disable-warning=ExperimentalWarning "${cliPath}" "$@"\n`, { mode: 0o755 });
    const home = scratch();
    // zsh -c reads .zshenv, and a PATH line there would put the real adb ahead of the stand-in: ZDOTDIR gives zsh a folder without one.
    const env = { ...process.env, ...tools.env, DIBS_HOME: home, MACHINE_HOME: home, ANDROID_AVD_HOME: join(home, 'avd'), ZDOTDIR: scratch() };
    const out = execFileSync(shell, ['-c', `${script}\necho "SIM=[$SIM]"`], { cwd: scratch('dibs plain '), env, encoding: 'utf8' });
    assert.match(out, /SIM=\[[0-9A-F-]{36}\]/);
    assert.deepEqual(await held(home), []);
  });

  // Source: the task goal, "uses a device without a lease only on a Mac where dibs was never set up": an upgrade removes the command, not the registry.
  test(`the documented project script without the dibs command, under ${shell}, uses the named simulator only where dibs has no registry`, async () => {
    const home = scratch();
    const env = { ...process.env, ...stubTools({}).env, DIBS_HOME: home, MACHINE_HOME: home, ZDOTDIR: scratch(), SIM: 'named-by-the-developer' };
    const start = () => spawnSync(shell, ['-c', `${projectScript()}\necho "SIM=[$SIM]"`], { cwd: scratch('dibs plain '), env, encoding: 'utf8' });
    assert.match(start().stdout, /SIM=\[named-by-the-developer\]/);
    expectExit(await cli(home, ['list']), 0); // makes the registry
    const r = start();
    assert.equal(r.status, 1, r.stderr);
    assert.equal(r.stdout, '');
    // Source: review of this task: the registry stays after dibs is removed on purpose, so the message must name the file that ends the stops.
    assert.ok(r.stderr.includes(join(home, 'leases.db')), r.stderr);
  });
}
