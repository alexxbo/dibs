import { before, test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { cpSync, mkdirSync, readFileSync, realpathSync, symlinkSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { cliHome, scratch, stubTools } from './helpers.ts';

const root = fileURLToPath(new URL('..', import.meta.url));
const npm = (cwd: string, args: string[]) => execFileSync('npm', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });

// A copy of the package without dist/, as a git install or the release job starts with.
let copy: string;
let installed: string;

before(() => {
  copy = scratch('dibs package ');
  for (const p of ['package.json', 'tsconfig.json', 'tsconfig.build.json', 'src', 'skills', 'inventory.example.yaml', 'CHANGELOG.md', 'scripts'])
    cpSync(join(root, p), join(copy, p), { recursive: true });
  symlinkSync(join(root, 'node_modules'), join(copy, 'node_modules'));
  // Source: npm builds a git install with `prepare`, so that alone must make the command.
  npm(copy, ['run', 'prepare']);
  // The release job's own edits of package.json, read from the workflow, then pack. The version comes from the tag.
  const edits = readFileSync(join(root, '.github/workflows/release.yml'), 'utf8').match(/^ +npm pkg .*$/gm) ?? [];
  execFileSync('sh', ['-ec', edits.join('\n')], { cwd: copy, env: { ...process.env, VERSION: '9.8.7' } });
  const out = scratch('dibs pack ');
  npm(copy, ['pack', '--pack-destination', out]);
  // Source: offline with an empty cache, the install gets only what the
  // tarball, and so its checksum, carries.
  const prefix = scratch('dibs prefix ');
  npm(out, ['install', '--global', '--offline', '--cache', scratch('dibs cache '), '--prefix', prefix, join(out, 'dibs-cli-9.8.7.tgz')]);
  installed = join(prefix, 'bin', 'dibs');
});

const dibs = (args: string[], env: Record<string, string> = {}, nodeArgs: string[] = []) =>
  spawnSync(process.execPath, [...nodeArgs, installed, ...args], { encoding: 'utf8', env: { ...process.env, ...stubTools({}).env, ...env } });

// Source: the installed command says which version it is.
test('the installed package says the version it was packed with', () => {
  const r = dibs(['--version']);
  assert.deepEqual([r.status, r.stdout, r.stderr], [0, '9.8.7\n', '']);
});

// Source: installing the release tarball must not ask the user to approve a script that the tarball does not carry.
test('the installed package declares no script that npm runs for it', () => {
  const manifest = JSON.parse(readFileSync(join(dirname(realpathSync(installed)), '..', 'package.json'), 'utf8'));
  assert.deepEqual(['preinstall', 'install', 'postinstall', 'prepare'].filter((s) => s in (manifest.scripts ?? {})), []);
});

test('the installed package reads inventory.yaml with the yaml it carries, and keeps stderr empty', () => {
  const home = cliHome('ports: {from: 19500, to: 19500}\n');
  // Node 24.0 warns that node:sqlite is experimental, newer 24.x releases do not: a preload warns the same way here.
  const warns = `data:text/javascript,process.once('beforeExit', () => process.emitWarning('SQLite is experimental', 'ExperimentalWarning'))`;
  const r = dibs(['take', 'port', '--run', 'x'], { DIBS_HOME: home, MACHINE_HOME: home }, ['--import', warns]);
  assert.equal(r.stderr, '');
  assert.equal(JSON.parse(r.stdout).leases[0].resource, 'port:19500');
});

// Source: an older Node gets dibs's own message, not an error of Node.
test('on a Node older than 24 the command says what it needs and exits 1', () => {
  const older = `data:text/javascript,Object.defineProperty(process.versions, 'node', { value: '18.20.8' })`;
  const r = dibs(['list'], { DIBS_HOME: scratch() }, ['--import', older]);
  assert.equal(r.status, 1);
  assert.match(JSON.parse(r.stderr).message, /needs Node\.js 24 or later; this is Node\.js 18\.20\.8/);
});

// Source: an install that reports success and installs no command is the defect; npm builds a global git install in a
// clone it deletes and links the command into it, unless --install-links.
test('prepare stops a global install from git that lacks --install-links, naming the flag', () => {
  const clone = join(scratch(), '_cacache', 'tmp', 'git-clone1a2b3c');
  mkdirSync(join(clone, 'scripts'), { recursive: true });
  cpSync(join(root, 'scripts/prepare.sh'), join(clone, 'scripts/prepare.sh'));
  const r = spawnSync('sh', ['scripts/prepare.sh'], { cwd: clone, encoding: 'utf8', env: { ...process.env, npm_config_global: 'true', npm_config_install_links: '' } });
  assert.equal(r.status, 1);
  assert.match(r.stderr, /npm install -g --install-links/);
});
