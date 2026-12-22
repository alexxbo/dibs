import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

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

// The release bumps the Homebrew formula in the tap: only its url and sha256 lines may change.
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
