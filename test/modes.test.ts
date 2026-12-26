import { test } from 'node:test';
import assert from 'node:assert/strict';
import { statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { openRegistry } from '../src/registry.ts';
import { realBootIo } from '../src/boot.ts';
import { cli, expectExit, scratch } from './helpers.ts';

// Source: the audit findings security-4 and leases-15: what dibs creates is for this account only, whatever the umask.
process.umask(0);
const mode = (p: string) => (statSync(p).mode & 0o777).toString(8);

test('a new registry folder is 0700, and leases.db with its -wal and -shm 0600', () => {
  const home = join(scratch(), 'home');
  const db = openRegistry(home);
  assert.deepEqual(
    [home, ...['leases.db', 'leases.db-wal', 'leases.db-shm'].map((f) => join(home, f))].map(mode),
    ['700', '600', '600', '600'],
  );
  db.close();
});

test('a new emulator log is 0600', () => {
  const log = join(scratch(), 'emulator-x.log');
  realBootIo('/usr/bin/true', new AbortController().signal).startEmulator([], log);
  assert.equal(mode(log), '600');
});

test('a home folder that skill install creates for a backup is 0700', async () => {
  const [home, user] = [join(scratch(), 'home'), scratch()];
  expectExit(await cli(home, ['skill', 'install'], { env: { HOME: user } }), 0);
  writeFileSync(join(user, '.claude', 'skills', 'dibs', 'SKILL.md'), 'edited\n');
  expectExit(await cli(home, ['skill', 'install'], { env: { HOME: user } }), 0);
  assert.equal(mode(home), '700');
});
