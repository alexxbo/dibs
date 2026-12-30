import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parse } from 'yaml';
import { scratch } from './helpers.ts';

const root = fileURLToPath(new URL('..', import.meta.url));
const SHA = 'a'.repeat(64);

const workflow = (name: string) => parse(readFileSync(join(root, `.github/workflows/${name}.yml`), 'utf8'));
type Step = { name?: string; id?: string; run?: string };
const step = (job: string, name: string): string =>
  workflow('release').jobs[job].steps.find((s: Step) => s.name === name)!.run!;
// Node gives bash a socket as stdin; bash then takes itself for a remote shell and reads ~/.bashrc, which on GitHub's
// macOS image puts the real gh ahead of the stand-in. --norc stops that.
const bash = (script: string, opts: { env: NodeJS.ProcessEnv; cwd?: string }) =>
  spawnSync('bash', ['--norc', '-e', '-c', script], { encoding: 'utf8', ...opts });
const stub = (dir: string, name: string, body: string) => writeFileSync(join(dir, name), `#!/bin/sh\n${body}\n`, { mode: 0o755 });

// Release-notes gate: a tag without a CHANGELOG section must not publish.
function notesRepo(changelog: string) {
  const dir = scratch('dibs scripts ');
  mkdirSync(join(dir, 'scripts'));
  copyFileSync(join(root, 'scripts/release-notes.sh'), join(dir, 'scripts/release-notes.sh'));
  writeFileSync(join(dir, 'CHANGELOG.md'), changelog);
  return join(dir, 'scripts/release-notes.sh');
}

const CHANGELOG = `# Changelog

## [Unreleased]

### Added

- Not yet released.

## [0.2.0-alpha.1] - 2026-01-02

### Added

- Pre-release feature.

## [0.1.0] - 2026-01-01

### Added

- First release.
`;

test('release notes: prints only the section of the version', () => {
  const out = execFileSync(notesRepo(CHANGELOG), ['0.1.0'], { encoding: 'utf8' });
  assert.match(out, /First release\./);
  assert.doesNotMatch(out, /Pre-release feature|Not yet released/);
});

test('release notes: a version without a section fails', () => {
  const r = spawnSync(notesRepo(CHANGELOG), ['0.3.0'], { encoding: 'utf8' });
  assert.equal(r.status, 1);
  assert.match(r.stderr, /No changelog entry for 0\.3\.0/);
});

// The release runs the script with macOS's bash 3.2 in a UTF-8 locale. A section can be 30,000 characters long, and a
// check that is not linear in that length outlasted the release job's time limit.
const releaseShell = { ...process.env, LC_ALL: 'en_US.UTF-8' };

test('release notes: a section of 30,000 characters prints whole within seconds', () => {
  const entries = '- A `take --boot` whose lease ends while the device boots now exits 13.\n'.repeat(420);
  const script = notesRepo(`## [0.2.0] - 2026-01-02\n\n### Fixed\n\n${entries}\n## [0.1.0] - 2026-01-01\n\n- First release.\n`);
  const r = spawnSync('/bin/bash', [script, '0.2.0'], { encoding: 'utf8', env: releaseShell, timeout: 10_000 });
  assert.equal(r.status, 0, r.error?.message ?? r.stderr);
  assert.equal(r.stdout, `\n### Fixed\n\n${entries}`);
});

test('release notes: a section that holds only white space fails', () => {
  const script = notesRepo('## [0.2.0] - 2026-01-02\n\n  \t\n\n## [0.1.0] - 2026-01-01\n\n- First release.\n');
  const r = spawnSync('/bin/bash', [script, '0.2.0'], { encoding: 'utf8', env: releaseShell });
  assert.deepEqual([r.status, r.stdout], [1, '']);
  assert.match(r.stderr, /No changelog entry for 0\.2\.0/);
});

// The bump script changes only the url and sha256 lines of the formula it is given.
const formula = () => {
  const dir = scratch('dibs formula ');
  const f = join(dir, 'dibs.rb');
  copyFileSync(join(root, 'packaging/dibs.rb'), f);
  return f;
};
const bump = (f: string, v: string, sha: string) =>
  spawnSync(join(root, 'scripts/update-formula.sh'), [f, v, sha], { encoding: 'utf8' });

test('formula bump: changes only the url and sha256 lines', () => {
  const f = formula();
  const before = readFileSync(f, 'utf8').split('\n');
  assert.equal(bump(f, '1.2.3-alpha.4', SHA).status, 0);
  const after = readFileSync(f, 'utf8').split('\n');
  const changed = after.flatMap((l, i) => (l !== before[i] ? [l] : []));
  assert.deepEqual(changed, [
    '  url "https://github.com/alexxbo/dibs/releases/download/v1.2.3-alpha.4/dibs-cli-1.2.3-alpha.4.tgz"',
    `  sha256 "${SHA}"`,
  ]);
});

test('formula bump: refuses a bad version, a bad checksum and a formula without the lines', () => {
  const f = formula();
  assert.equal(bump(f, 'v1.2', SHA).status, 1);
  assert.equal(bump(f, '1.2.3', 'abc').status, 1);
  const bare = join(scratch('dibs formula '), 'x.rb');
  writeFileSync(bare, 'class X < Formula\nend\n');
  assert.equal(bump(bare, '1.2.3', SHA).status, 1);
});

// The rerun workflow must repeat a run that got no machine and leave a real failure red. A stand-in gh answers the job
// list through the workflow's own --jq filter and logs the rerun it is asked for.
function rerunStep(jobs: object[], gh: { rerunExit?: number; status?: string; viewExit?: number } = {}) {
  const dir = scratch('dibs rerun ');
  const log = join(dir, 'log');
  writeFileSync(log, '');
  writeFileSync(join(dir, 'jobs.json'), JSON.stringify({ jobs }));
  writeFileSync(
    join(dir, 'gh'),
    `#!/bin/sh
case "$1 $2" in
  "run rerun") shift 2; echo "$*" >> "$LOG"; exit ${gh.rerunExit ?? 0} ;;
  "run view") echo ${gh.status ?? ''}; exit ${gh.viewExit ?? 0} ;;
  "api "*) while [ "$1" != --jq ]; do shift; done; exec jq -r "$2" "$JOBS" ;;
  *) exit 64 ;;
esac
`,
    { mode: 0o755 },
  );
  const r = bash(workflow('rerun').jobs.rerun.steps[0].run, {
    env: { PATH: `${dir}:${process.env.PATH}`, LOG: log, JOBS: join(dir, 'jobs.json'), GH_REPO: 'o/r', RUN: '7', ATTEMPT: '1' },
  });
  return { status: r.status, reruns: readFileSync(log, 'utf8').trim(), stderr: r.stderr };
}
const unacquired = { conclusion: 'cancelled', steps: [] };
const failed = { conclusion: 'failure', steps: [{ name: 'Tests' }] };
// The job of CI that only reports its test parts, by the name that the job list gives it.
const gateFailed = { name: 'build', conclusion: 'failure', steps: [{ name: 'Both parts passed' }] };
const passed = { conclusion: 'success', steps: [{ name: 'Tests' }] };
const skipped = { conclusion: 'skipped', steps: [] };

test('rerun: a run whose failed jobs got no machine is rerun once', () => {
  assert.deepEqual(rerunStep([unacquired]), { status: 0, reruns: '7 --failed', stderr: '' });
  assert.equal(rerunStep([unacquired, skipped]).reruns, '7 --failed');
  assert.equal(rerunStep([passed, unacquired]).reruns, '7 --failed');
});

test('rerun: a run in which a job started and failed stays red', () => {
  for (const jobs of [[failed], [failed, unacquired], [{ conclusion: 'cancelled', steps: [{ name: 'Tests' }] }]])
    assert.deepEqual(rerunStep(jobs), { status: 0, reruns: '', stderr: '' });
});

// Source: DIBS keeps rerunning runs that got no machine; CI's build job runs and fails whenever a test part did not pass.
test('rerun: the failed build job of CI neither stops nor causes a rerun', () => {
  assert.equal(rerunStep([unacquired, passed, gateFailed]).reruns, '7 --failed');
  assert.equal(rerunStep([unacquired, unacquired, gateFailed]).reruns, '7 --failed');
  for (const jobs of [[failed, passed, gateFailed], [failed, unacquired, gateFailed], [passed, passed, gateFailed]])
    assert.equal(rerunStep(jobs).reruns, '');
});

test('rerun: a refused request is an error only when nobody else reran the run', () => {
  assert.equal(rerunStep([unacquired], { rerunExit: 1, status: 'queued' }).status, 0);
  assert.equal(rerunStep([unacquired], { rerunExit: 1, status: 'completed' }).status, 1);
  assert.equal(rerunStep([unacquired], { rerunExit: 1, viewExit: 1 }).status, 1);
});

// Source: the user's ask to split the tests over two machines with none lost and none run twice.
test('ci: the parts of the matrix run every test file, each in one part', () => {
  const { strategy, steps } = workflow('ci').jobs.test;
  const parts: number[] = strategy.matrix.part;
  assert.ok(parts.length > 1);
  const { run } = steps.find((s: Step) => s.name === 'Tests');
  const dir = scratch('dibs parts ');
  stub(dir, 'npm', `printf '%s\\n' "$@"`);
  // The step of each part as the workflow runs it, with a stand-in npm that prints what the step asks it to run.
  const files = parts.flatMap((part) => {
    const r = bash(run.replace('${{ matrix.part }}', `${part}`), { cwd: root, env: { PATH: `${dir}:${process.env.PATH}` } });
    assert.equal(r.status, 0, r.stderr);
    const [command, script, separator, ...asked] = r.stdout.trim().split('\n');
    assert.deepEqual([command, script, separator], ['run', 'test:files', '--']);
    return asked;
  });
  const all = readdirSync(join(root, 'test')).filter((f) => f.endsWith('.test.ts')).map((f) => `test/${f}`);
  assert.deepEqual(files.sort(), all.sort());
});

// Source: the user's words: the required check stays build, and it is red if any part failed, was cancelled or was
// skipped. GitHub counts a skipped required check as passed, so the job must run after parts that did not succeed.
test('ci: build waits for the test parts and passes only when they succeeded', () => {
  const { build } = workflow('ci').jobs;
  assert.equal(build.needs, 'test');
  assert.equal(new Function('always', `return ${build.if}`)(() => true), true);
  const [{ run, env }] = build.steps;
  assert.equal(env.PARTS, '${{ needs.test.result }}');
  for (const [result, status] of [['success', 0], ['failure', 1], ['cancelled', 1], ['skipped', 1]] as const)
    assert.equal(bash(run, { env: { PATH: process.env.PATH, PARTS: result } }).status, status, result);
});

// The release's wait for CI, with a stand-in gh that answers the runs of one commit of main through the step's own --jq
// filter, one recorded answer for each look and then the last again. The answers in fixtures/ci-runs.json are GitHub's.
const ciRuns = JSON.parse(readFileSync(join(root, 'test/fixtures/ci-runs.json'), 'utf8'));
function waitForCi(...answers: object[]) {
  const dir = scratch('dibs wait ');
  const env = { PATH: process.env.PATH, HOME: dir, GIT_CONFIG_NOSYSTEM: '1' };
  const git = (...args: string[]) =>
    execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], { cwd: dir, env, encoding: 'utf8' }).trim();
  git('init', '-q');
  git('commit', '-q', '--allow-empty', '-m', 'tagged');
  answers.forEach((a, i) => writeFileSync(join(dir, `answer${i}`), JSON.stringify(a)));
  writeFileSync(join(dir, 'looks'), '');
  writeFileSync(join(dir, 'slept'), '');
  stub(dir, 'sleep', `echo "$1" >> "${dir}/slept"`);
  // Any other question gets no run: another workflow, commit, branch or event must not let a release through.
  stub(
    dir,
    'gh',
    `case "$2" in
  "repos/o/r/actions/workflows/ci.yml/runs?head_sha=${git('rev-parse', 'HEAD')}&branch=main&event=push&per_page=1") ;;
  *) exit 64 ;;
esac
n=$(wc -l < "${dir}/looks" | tr -d ' ')
echo >> "${dir}/looks"
[ -f "${dir}/answer$n" ] || n=${answers.length - 1}
exec jq -r "$4" "${dir}/answer$n"`,
  );
  const r = bash(step('release', 'Wait for the CI of this commit'), {
    cwd: dir,
    env: { ...env, PATH: `${dir}:${process.env.PATH}`, GITHUB_REPOSITORY: 'o/r' },
  });
  const slept = readFileSync(join(dir, 'slept'), 'utf8').split('\n').reduce((sum, seconds) => sum + Number(seconds), 0);
  return { status: r.status, stdout: r.stdout, looks: readFileSync(join(dir, 'looks'), 'utf8').length, slept };
}

// Source: the user's words: the release waits for the green check of the same commit, and there is no release without it.
test('release: a green CI run of the tagged commit lets the release go on, also one that finishes later', () => {
  const [green] = ciRuns.green.workflow_runs;
  const running = { total_count: 1, workflow_runs: [{ ...green, status: 'in_progress', conclusion: null }] };
  assert.equal(waitForCi(ciRuns.green).status, 0);
  const later = waitForCi(ciRuns.none, running, ciRuns.green);
  assert.deepEqual([later.status, later.looks], [0, 3]);
});

test('release: a red CI run, or none that finishes, stops the release', () => {
  const red = waitForCi(ciRuns.red);
  assert.deepEqual([red.status, red.looks], [1, 1]);
  assert.match(red.stdout, /ended with failure/);
  const none = waitForCi(ciRuns.none);
  assert.equal(none.status, 1);
  assert.match(none.stdout, /No finished CI run/);
  // The step's limit and the job's own steps must fit in the job's time limit.
  assert.ok(none.slept > 0 && none.slept < workflow('release').jobs.release['timeout-minutes'] * 60, `waits ${none.slept} s`);
});

test('release: the wait for CI stands before anything that builds or publishes', () => {
  const names = workflow('release').jobs.release.steps.map((s: Step & { uses?: string }) => s.name ?? s.run);
  const wait = names.indexOf('Wait for the CI of this commit');
  assert.ok(wait >= 0 && wait < names.indexOf('npm ci') && wait < names.indexOf('Publish'), names.join(', '));
});

// A pre-release must not reach brew, and a tag off main must publish nothing. The version step runs in a scratch
// repository whose origin/main is one commit behind a side branch.
function versionStep(tag: string, { repository = 'alexxbo/dibs', offMain = false } = {}) {
  const dir = scratch('dibs version ');
  const env = { PATH: process.env.PATH, HOME: dir, GIT_CONFIG_NOSYSTEM: '1' };
  const git = (...args: string[]) =>
    execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], { cwd: dir, env });
  git('init', '-q');
  git('commit', '-q', '--allow-empty', '-m', 'on main');
  git('update-ref', 'refs/remotes/origin/main', 'HEAD');
  if (offMain) git('commit', '-q', '--allow-empty', '-m', 'not on main');
  writeFileSync(join(dir, 'env'), '');
  writeFileSync(join(dir, 'output'), '');
  const r = bash(step('release', 'Version from tag'), {
    cwd: dir,
    env: { ...env, GITHUB_REF_NAME: tag, GITHUB_REPOSITORY: repository, GITHUB_ENV: join(dir, 'env'), GITHUB_OUTPUT: join(dir, 'output') },
  });
  const read = (f: string) => readFileSync(join(dir, f), 'utf8').trim();
  return { status: r.status, env: read('env'), output: read('output') };
}

// What the version step must write for the formula job to run, read from that job's own condition.
function formulaGate() {
  const { jobs } = workflow('release');
  const [, name] = /needs\.release\.outputs\.(\w+) == 'true'/.exec(jobs.formula.if ?? '') ?? [];
  assert.ok(name, 'the formula job has no condition on the release job');
  const [, id, key] = /steps\.(\w+)\.outputs\.(\w+)/.exec(jobs.release.outputs[name])!;
  assert.equal(jobs.release.steps.find((s: Step) => s.name === 'Version from tag').id, id);
  return (run: { output: string }) => run.output === `${key}=true`;
}

test('release: only a stable version of the main repository reaches Homebrew', () => {
  const opens = formulaGate();
  const stable = versionStep('v0.4.0');
  assert.deepEqual([stable.status, stable.env, opens(stable)], [0, 'VERSION=0.4.0', true]);
  for (const run of [versionStep('v0.4.0-alpha.1'), versionStep('v0.4.0', { repository: 'someone/dibs' })])
    assert.deepEqual([run.status, opens(run)], [0, false]);
});

test('release: a malformed tag or a commit that is not on main publishes nothing', () => {
  for (const tag of ['v1.2', 'vbanana', 'v1.2.3.4']) assert.equal(versionStep(tag).status, 1, tag);
  assert.equal(versionStep('v0.4.0', { offMain: true }).status, 1);
});

// The formula steps against a local bare repository that stands in for the tap: git rewrites the tap's address to it,
// and ssh is a stand-in that fails, so nothing here can reach the real tap.
function tap(version: string) {
  const dir = scratch('dibs tap ');
  const bin = join(dir, 'bin');
  const home = join(dir, 'home');
  const remote = join(dir, 'tap.git');
  mkdirSync(bin);
  mkdirSync(home);
  stub(bin, 'ssh', 'exit 1');
  stub(
    bin,
    'gh',
    `case "$1 $2" in
  "api meta") echo "github.com ssh-ed25519 AAAA" ;;
  "release download") while [ "$1" != --dir ]; do shift; done; echo "${SHA}  x.tgz" > "$2/dibs-cli-$VERSION.tgz.sha256" ;;
  *) exit 64 ;;
esac`,
  );
  writeFileSync(
    join(dir, 'gitconfig'),
    `[url "${remote}"]\n\tinsteadOf = git@github.com:alexxbo/homebrew-tap.git\n[user]\n\tname = t\n\temail = t@example.com\n`,
  );
  const env = { PATH: `${bin}:${process.env.PATH}`, HOME: home, GIT_CONFIG_GLOBAL: join(dir, 'gitconfig'), GIT_CONFIG_NOSYSTEM: '1' };
  const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, env, encoding: 'utf8' });
  git(dir, 'init', '-q', '--bare', '-b', 'main', remote);
  const clone = (name: string) => {
    git(dir, 'clone', '-q', remote, name);
    return join(dir, name);
  };
  const seed = clone('seed');
  mkdirSync(join(seed, 'Formula'));
  const f = join(seed, 'Formula/dibs.rb');
  copyFileSync(join(root, 'packaging/dibs.rb'), f);
  assert.equal(bump(f, version, SHA).status, 0);
  git(seed, 'add', '.');
  git(seed, 'commit', '-qm', `Update dibs to ${version}`);
  git(seed, 'push', '-q', 'origin', 'HEAD:main');

  const release = (next: string, key = 'key') => {
    const temp = mkdtempSync(join(dir, 'run '));
    const stepEnv = { ...env, VERSION: next, GITHUB_REF_NAME: `v${next}`, RUNNER_TEMP: temp };
    const fill = bash(step('formula', 'Fill the formula'), { cwd: root, env: stepEnv });
    assert.equal(fill.status, 0, fill.stderr);
    return bash(step('formula', 'Push the formula to the tap'), { cwd: root, env: { ...stepEnv, TAP_DEPLOY_KEY: key } });
  };
  // Another writer's commit that lands just before the step's first push, which the tap then rejects.
  const race = (change: (checkout: string) => void) => {
    const other = clone('other');
    change(other);
    git(other, 'add', '.');
    git(other, 'commit', '-qm', 'another writer');
    // git reads the tap's main before this hook runs, so the push that follows it is rejected.
    mkdirSync(join(dir, 'hooks'));
    writeFileSync(join(dir, 'race'), '');
    stub(
      join(dir, 'hooks'),
      'pre-push',
      `[ -f "${dir}/race" ] || exit 0
rm "${dir}/race"
unset GIT_DIR
git -C "${other}" push -q origin HEAD:main`,
    );
    git(dir, 'config', '--global', 'core.hooksPath', join(dir, 'hooks'));
  };
  const show = (path: string) => git(remote, 'show', `main:${path}`);
  const served = () => /dibs-cli-(.+)\.tgz"/.exec(show('Formula/dibs.rb'))![1];
  const commits = () => Number(git(remote, 'rev-list', '--count', 'main'));
  return { release, race, served, show, commits };
}

test('release: the tap takes a higher version, keeps the same one and refuses a lower one', () => {
  const t = tap('0.9.0');
  assert.equal(t.release('0.10.0').status, 0);
  assert.equal(t.served(), '0.10.0');
  assert.equal(t.release('0.10.0').status, 0);
  assert.equal(t.commits(), 2);
  for (const older of ['0.9.1', '0.2.3']) assert.equal(t.release(older).status, 1, older);
  assert.deepEqual([t.served(), t.commits()], ['0.10.0', 2]);
});

test('release: a stable version replaces a pre-release of the same number', () => {
  const t = tap('0.4.0-alpha.1');
  assert.equal(t.release('0.4.0').status, 0);
  assert.equal(t.served(), '0.4.0');
});

test('release: a push that another writer beat is made again on top of theirs', () => {
  const t = tap('0.3.0');
  t.race((c) => writeFileSync(join(c, 'Formula/other.rb'), 'other\n'));
  const r = t.release('0.4.0');
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual([t.served(), t.show('Formula/other.rb'), t.commits()], ['0.4.0', 'other\n', 3]);
});

test('release: a push beaten by a higher dibs version leaves that version', () => {
  const t = tap('0.3.0');
  t.race((c) => assert.equal(bump(join(c, 'Formula/dibs.rb'), '0.5.0', SHA).status, 0));
  assert.equal(t.release('0.4.0').status, 1);
  assert.equal(t.served(), '0.5.0');
});

test('release: a missing deploy key fails the formula job', () => {
  const t = tap('0.3.0');
  assert.equal(t.release('0.4.0', '').status, 1);
  assert.equal(t.served(), '0.3.0');
});

// The public release says that Homebrew lacks the version until the formula job succeeds.
function note(body: string, result: string) {
  const dir = scratch('dibs note ');
  writeFileSync(join(dir, 'body'), body);
  stub(
    dir,
    'gh',
    `case "$1 $2" in
  "release view") cat "${dir}/body" ;;
  "release edit") while [ "$1" != --notes-file ]; do shift; done; cp "$2" "${dir}/body" ;;
  *) exit 64 ;;
esac`,
  );
  const r = bash(step('homebrew-note', 'Say whether Homebrew has this version'), {
    env: { PATH: `${dir}:${process.env.PATH}`, GITHUB_REF_NAME: 'v0.4.0', RUNNER_TEMP: dir, FORMULA: result },
  });
  assert.equal(r.status, 0, r.stderr);
  return readFileSync(join(dir, 'body'), 'utf8');
}

// A note on a release that did not just succeed could be false: "Re-run all jobs" on a good release fails at Publish. The
// condition uses only syntax that GitHub and JavaScript read the same way.
test('release: the notes are touched only after the release job of a Homebrew version succeeded', () => {
  const condition = workflow('release').jobs['homebrew-note'].if;
  const runs = (result: string, homebrew: string) =>
    new Function('always', 'needs', `return ${condition}`)(() => true, { release: { result, outputs: { homebrew } } });
  assert.deepEqual(
    [runs('success', 'true'), runs('failure', 'true'), runs('cancelled', 'true'), runs('success', 'false')],
    [true, false, false, false],
  );
});

test('release: the notes say once that Homebrew lacks the version, and stop saying it after a successful retry', () => {
  const notes = '### Fixed\n\n- A thing.\n';
  const failed = note(notes, 'failure');
  assert.match(failed.split('\n')[0], /Homebrew does not have this version/);
  assert.ok(failed.endsWith(notes));
  assert.equal(note(failed, 'cancelled'), failed);
  assert.equal(note(failed, 'success'), notes);
});

// Homebrew's inreplace stops the install when the text it replaces is not in the file.
test('formula: the first line it rewrites is the first line of the CLI', () => {
  const [, expected] = /"(#![^"]*)",/.exec(readFileSync(join(root, 'packaging/dibs.rb'), 'utf8'))!;
  const line = readFileSync(join(root, 'src/bin.ts'), 'utf8').split('\n')[0];
  assert.ok(line.startsWith(expected), `packaging/dibs.rb replaces "${expected}", src/bin.ts starts with "${line}"`);
});

function checkFormula(failing: string, env: NodeJS.ProcessEnv = { GITHUB_ACTIONS: 'true' }) {
  const dir = scratch('dibs brew ');
  mkdirSync(join(dir, 'Formula'));
  writeFileSync(join(dir, 'log'), '');
  stub(
    dir,
    'brew',
    `echo "$1" >> "${dir}/log"
[ "$1" = "${failing}" ] && exit 1
case "$1" in --repository) echo "${dir}" ;; commands) echo trust ;; esac`,
  );
  copyFileSync(join(root, 'packaging/dibs.rb'), join(dir, 'dibs.rb'));
  const r = bash(step('formula', 'Install and test the formula'), {
    cwd: root,
    env: { PATH: `${dir}:${process.env.PATH}`, RUNNER_TEMP: dir, ...env },
  });
  return { status: r.status, calls: readFileSync(join(dir, 'log'), 'utf8').split('\n') };
}

test('release: an install, test or audit that fails stops the formula before the push', () => {
  assert.equal(checkFormula('none').status, 0);
  for (const failing of ['install', 'test', 'audit']) assert.notEqual(checkFormula(failing).status, 0, failing);
  const names = workflow('release').jobs.formula.steps.map((s: Step) => s.name);
  const check = names.indexOf('Install and test the formula');
  assert.ok(check >= 0 && check < names.indexOf('Push the formula to the tap'));
});

test('formula check: does not touch the Homebrew of a machine that is not a GitHub runner', () => {
  const r = checkFormula('none', {});
  assert.equal(r.status, 2);
  assert.deepEqual(r.calls, ['']);
});

// Without a limit a hung job holds a runner for six hours.
test('workflows: every job has a time limit, and a newer push to a pull request cancels the older run', () => {
  for (const name of readdirSync(join(root, '.github/workflows'))) {
    const { jobs } = workflow(name.replace(/\.yml$/, ''));
    for (const [id, job] of Object.entries<{ 'timeout-minutes'?: number }>(jobs))
      assert.ok(job['timeout-minutes'], `${name}: ${id} has no timeout-minutes`);
  }
  assert.ok(workflow('ci').concurrency?.['cancel-in-progress']);
});

// Source: an action named by a tag can be moved by its owner, and checkout leaves the job's
// token in .git/config unless told not to.
test('workflows: every action is pinned to a commit and no checkout keeps the token on disk', () => {
  const dir = join(root, '.github/workflows');
  const steps = readdirSync(dir).flatMap((f) =>
    Object.values(parse(readFileSync(join(dir, f), 'utf8')).jobs as Record<string, { steps: { uses?: string; with?: Record<string, unknown> }[] }>).flatMap((j) => j.steps),
  ).filter((s) => s.uses);
  assert.ok(steps.length > 0);
  for (const s of steps) {
    assert.match(s.uses!, /@[0-9a-f]{40}$/);
    if (s.uses!.startsWith('actions/checkout@')) assert.equal(s.with?.['persist-credentials'], false, s.uses);
  }
});

// The version rule of a release, run as the workflow runs it, in a repository that has released 0.4.2.
function versionRule(version: string, { section = '### Fixed', schema = '4' } = {}) {
  const dir = scratch('dibs rule ');
  mkdirSync(join(dir, 'scripts'));
  mkdirSync(join(dir, 'src'));
  for (const s of ['check-version.sh', 'release-notes.sh']) copyFileSync(join(root, 'scripts', s), join(dir, 'scripts', s));
  const env = { PATH: process.env.PATH, HOME: dir, GIT_CONFIG_NOSYSTEM: '1' };
  const git = (...args: string[]) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], { cwd: dir, env });
  const registry = readFileSync(join(root, 'src/registry.ts'), 'utf8');
  const withSchema = (n: string) => writeFileSync(join(dir, 'src/registry.ts'), registry.replace(/^(const SCHEMA_VERSION = )\d+;/m, `$1${n};`));
  git('init', '-q');
  withSchema('4');
  git('add', '.');
  git('commit', '-q', '-m', 'released');
  // A higher release of another line and a pre-release must not be taken for the one before.
  for (const tag of ['v0.4.2', 'v0.6.0', 'v0.4.3-rc.1']) git('tag', tag);
  withSchema(schema);
  writeFileSync(join(dir, 'CHANGELOG.md'), `## [${version}] - 2027-01-02\n\n${section}\n\n- An entry.\n\n## [0.4.2] - 2026-12-28\n\n### Changed\n\n- Older.\n`);
  return bash(step('release', 'Version rule'), { cwd: dir, env: { ...env, VERSION: version } });
}

// Source: spec of DIBS-343: the release refuses a tag that raises only the third number when its CHANGELOG section has
// Changed or Removed, or SCHEMA_VERSION differs.
test('release: a change of what commands do cannot go out under a new third number', () => {
  for (const [version, change] of [['0.4.3', { section: '### Changed' }], ['0.4.3', { section: '### Removed' }], ['0.4.3', { schema: '5' }], ['0.4.3-rc.2', { section: '### Changed' }]] as const) {
    const r = versionRule(version, change);
    assert.equal(r.status, 1, `${version} ${JSON.stringify(change)}: ${r.stderr}`);
    assert.match(r.stderr, /raise the second number/);
  }
  for (const [version, change] of [['0.4.3', {}], ['0.4.3', { section: '### Added' }], ['0.5.0', { section: '### Changed', schema: '5' }], ['1.0.0', { section: '### Removed' }]] as const) {
    const r = versionRule(version, change);
    assert.equal(r.status, 0, `${version} ${JSON.stringify(change)}: ${r.stderr}`);
  }
});
