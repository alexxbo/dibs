import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parse } from 'yaml';

const root = fileURLToPath(new URL('..', import.meta.url));
const SHA = 'a'.repeat(64);

// Release-notes gate: a tag without a CHANGELOG section must not publish.
function notesRepo(changelog: string) {
  const dir = mkdtempSync(join(tmpdir(), 'dibs scripts '));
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

// The bump script changes only the url and sha256 lines of the formula it is given.
const formula = () => {
  const dir = mkdtempSync(join(tmpdir(), 'dibs formula '));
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
  const bare = join(mkdtempSync(join(tmpdir(), 'dibs formula ')), 'x.rb');
  writeFileSync(bare, 'class X < Formula\nend\n');
  assert.equal(bump(bare, '1.2.3', SHA).status, 1);
});

// The rerun workflow must repeat a run that got no machine and leave a real failure red. A stand-in gh answers the job
// list through the workflow's own --jq filter and logs the rerun it is asked for.
function rerunStep(jobs: object[], gh: { rerunExit?: number; status?: string; viewExit?: number } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'dibs rerun '));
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
  const workflow = parse(readFileSync(join(root, '.github/workflows/rerun.yml'), 'utf8'));
  // Node gives bash a socket as stdin; bash then takes itself for a remote shell and reads ~/.bashrc, which on GitHub's
  // macOS image puts the real gh ahead of the stand-in. --norc stops that.
  const r = spawnSync('bash', ['--norc', '-e', '-c', workflow.jobs.rerun.steps[0].run], {
    encoding: 'utf8',
    env: { PATH: `${dir}:${process.env.PATH}`, LOG: log, JOBS: join(dir, 'jobs.json'), GH_REPO: 'o/r', RUN: '7', ATTEMPT: '1' },
  });
  return { status: r.status, reruns: readFileSync(log, 'utf8').trim(), stderr: r.stderr };
}
const unacquired = { conclusion: 'cancelled', steps: [] };
const failed = { conclusion: 'failure', steps: [{ name: 'Tests' }] };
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

test('rerun: a refused request is an error only when nobody else reran the run', () => {
  assert.equal(rerunStep([unacquired], { rerunExit: 1, status: 'queued' }).status, 0);
  assert.equal(rerunStep([unacquired], { rerunExit: 1, status: 'completed' }).status, 1);
  assert.equal(rerunStep([unacquired], { rerunExit: 1, viewExit: 1 }).status, 1);
});
