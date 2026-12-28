import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { copyFileSync, cpSync, existsSync, mkdirSync, readFileSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { cliHome, errorJson, json, scratch, stubTools, until } from './helpers.ts';

const root = fileURLToPath(new URL('..', import.meta.url));
// The formula that a release of 0.4.2 puts in the tap, filled as the release workflow fills it.
const FORMULA = join(scratch(), 'dibs.rb');
copyFileSync(join(root, 'packaging/dibs.rb'), FORMULA);
execFileSync(join(root, 'scripts/update-formula.sh'), [FORMULA, '0.4.2', 'a'.repeat(64)]);
const STAND_IN = new URL('./fixtures/formula-fetch.ts', import.meta.url).href;
const HOUR = 3_600_000;

// A build from source never asks, so these tests run a copy of the package that carries a release number.
function packageOf(version: string, dir = scratch('dibs release ')) {
  for (const p of ['src', 'skills']) cpSync(join(root, p), join(dir, p), { recursive: true });
  const manifest = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ ...manifest, version }));
  symlinkSync(join(root, 'node_modules'), join(dir, 'node_modules'));
  return dir;
}

const TOOLS = stubTools({}).env;
const old = packageOf('0.4.1');

type Opts = { env?: Record<string, string>; pkg?: string; terminal?: boolean; entry?: string };
function machine() {
  const home = cliHome('ports: {from: 19600, to: 19600}\n');
  const log = join(scratch(), 'fetches.log');
  const run = (args: string[], { env, pkg = old, terminal, entry = 'src/cli.ts' }: Opts = {}) => {
    const node = [process.execPath, '--disable-warning=ExperimentalWarning', join(pkg, entry), ...args];
    // script(1) gives the command a real terminal and puts both of its streams on stdout.
    const [bin, ...rest] = terminal ? ['/usr/bin/script', '-q', '/dev/null', ...node] : node;
    const r = spawnSync(bin!, rest, {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      env: {
        ...process.env, ...TOOLS, HOME: join(home, 'user'), DIBS_HOME: home, MACHINE_HOME: home, CI: '', DIBS_NO_UPDATE_CHECK: '',
        NODE_OPTIONS: `--import=${STAND_IN}`, DIBS_TEST_FORMULA: FORMULA, DIBS_TEST_FETCHES: log, ...env,
      },
    });
    // What script(1) echoes for the end of its own empty input.
    return { code: r.status, stdout: r.stdout.replace('^D\b\b', '').replaceAll('\r\n', '\n'), stderr: r.stderr };
  };
  const state = () => (existsSync(join(home, 'update.json')) ? JSON.parse(readFileSync(join(home, 'update.json'), 'utf8')) : {});
  const write = (s: object) => writeFileSync(join(home, 'update.json'), JSON.stringify(s));
  const fetches = () => (existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n').map((l) => JSON.parse(l)) : []);
  // The process that a command starts, run here to its end. By its real path, as dibs starts it: the temp folder is behind a link.
  const check = () => assert.equal(run(['--check', home], { entry: 'src/update.ts', pkg: realpathSync(old) }).code, 0);
  const checked = () => until('the check wrote what it read', () => state().checked_at !== undefined);
  return { home, run, state, write, fetches, check, checked };
}

// A check that has just succeeded, so a command starts none.
const known = (latest: string) => ({ latest, checked_at: Date.now(), tried_at: Date.now() });

const LINE = `
dibs 0.4.2 is out, you have 0.4.1. To update: npm install -g --allow-remote=all https://github.com/alexxbo/dibs/releases/download/v0.4.2/dibs-cli-0.4.2.tgz
What changed: https://github.com/alexxbo/dibs/releases/tag/v0.4.2
`;
const LIST = '{\n  "leases": [],\n  "pools": []\n}\n';

// Source: the captain asked that dibs say in the terminal when a new version is out; spec of DIBS-343: it reads the tap's formula
// once a day from a separate process and says it after the answer, once a day.
test('a terminal hears of the version in the tap once, after the answer', async () => {
  const m = machine();
  assert.equal(m.run(['list'], { terminal: true }).stdout, LIST);
  await m.checked();
  assert.deepEqual(m.fetches(), [{ url: 'https://raw.githubusercontent.com/alexxbo/homebrew-tap/main/Formula/dibs.rb', agent: 'dibs' }]);
  assert.equal(m.run(['list'], { terminal: true }).stdout, LIST + LINE);
  assert.equal(m.run(['list'], { terminal: true }).stdout, LIST);
  m.write({ ...m.state(), told: { version: '0.4.2', at: Date.now() - 24 * HOUR } });
  assert.equal(m.run(['list'], { terminal: true }).stdout, LIST + LINE);
  assert.equal(m.fetches().length, 1);
});

// Source: spec of DIBS-343: stdout, the error JSON and exit codes stay; the line is only for a terminal. docs/reference.md: only after
// a command that succeeds.
test('a pipe and a failed command get nothing added', () => {
  const m = machine();
  m.write(known('0.4.2'));
  const ok = m.run(['list']);
  assert.deepEqual([ok.code, ok.stdout, ok.stderr], [0, LIST, '']);
  const failed = m.run(['take', 'nothing']);
  assert.deepEqual([failed.code, failed.stdout, failed.stderr.split('\n').length, errorJson({ ...failed, code: failed.code! }).error], [3, '', 2, 'unknown-resource']);
  // Refused with an error, ended with the code of its command, and answered with findings.
  mkdirSync(join(m.home, 'user/.claude/skills/dibs'), { recursive: true });
  for (const [args, code] of [[['take', 'nothing'], 3], [['run', '--take', 'port', '--', 'sh', '-c', 'exit 7'], 7], [['doctor'], 10]] as const) {
    const r = m.run([...args], { terminal: true });
    assert.equal(r.code, code, r.stdout);
    assert.doesNotMatch(r.stdout, /is out/, args[0]);
  }
});

// Source: spec of DIBS-343: exit codes stay. Homebrew removes the Node that runs dibs when it upgrades it, also under a long dibs run.
test('a check process that cannot start leaves the command as it was', () => {
  const m = machine();
  const gone = encodeURIComponent(`process.execPath = '/no-such/node'`);
  const r = m.run(['list'], { env: { NODE_OPTIONS: `--import=data:text/javascript,${gone}` } });
  assert.deepEqual([r.code, r.stdout, r.stderr], [0, LIST, '']);
});

// Source: spec of DIBS-343: CI, DIBS_NO_UPDATE_CHECK=1, off and a build from source make no request and print no line.
test('CI, the variable, off and a build from source neither ask nor tell', () => {
  const source = packageOf('0.0.0-dev');
  for (const [name, state, opts] of [
    ['CI', {}, { env: { CI: 'true' } }],
    ['DIBS_NO_UPDATE_CHECK', {}, { env: { DIBS_NO_UPDATE_CHECK: '1' } }],
    ['off', { mode: 'off' }, {}],
    ['source build', {}, { pkg: source }],
  ] as [string, object, Opts][]) {
    const m = machine();
    // A newer version on record and a check long due: only the switch holds both back.
    const before = { ...state, latest: '0.4.2' };
    m.write(before);
    assert.equal(m.run(['list'], { ...opts, terminal: true }).stdout, LIST, name);
    // The attempt is written before the process for it starts, so an unchanged file means none started.
    assert.deepEqual(m.state(), before, name);
  }
});

// Source: spec of DIBS-343: success once in 24 h, failure once an hour.
test('a failed check is made again after an hour, a successful one after a day', async () => {
  const m = machine();
  const down = { env: { DIBS_TEST_FORMULA: join(scratch(), 'no-network') } };
  const failed = m.run(['list'], down);
  assert.deepEqual([failed.code, failed.stdout, failed.stderr], [0, LIST, '']);
  await until('the request', () => m.fetches().length === 1);
  const tried = m.state().tried_at;
  m.run(['list']);
  assert.equal(m.state().tried_at, tried, 'asked again within the hour');
  m.write({ tried_at: Date.now() - HOUR });
  m.run(['list']);
  await m.checked();
  assert.equal(m.fetches().length, 2);
  const { checked_at } = m.state();
  m.write({ ...m.state(), tried_at: Date.now() - 23 * HOUR, checked_at: Date.now() - 23 * HOUR });
  m.run(['list']);
  assert.ok(m.state().tried_at < checked_at - 22 * HOUR, 'asked again within the day');
  m.write({ ...m.state(), checked_at: Date.now() - 24 * HOUR });
  m.run(['list']);
  await until('the request of the next day', () => m.fetches().length === 3);
});

// Source: spec of DIBS-343: one checking process at a time. The commands must be side by side for certain: the test holds
// the lock of update.json until all have answered, so each has found the check due.
test('commands side by side start one check', async () => {
  const m = machine();
  const started = join(scratch(), 'fetches.log');
  const held = new DatabaseSync(join(m.home, 'update.lock'));
  held.exec('BEGIN EXCLUSIVE');
  const env = { ...process.env, ...TOOLS, HOME: join(m.home, 'user'), DIBS_HOME: m.home, CI: '', DIBS_NO_UPDATE_CHECK: '', NODE_OPTIONS: `--import=${STAND_IN}`, DIBS_TEST_FORMULA: FORMULA, DIBS_TEST_FETCHES: started };
  const calls = [1, 2, 3, 4].map(() => spawn(process.execPath, ['--disable-warning=ExperimentalWarning', join(old, 'src/cli.ts'), 'list'], { env, stdio: ['ignore', 'pipe', 'inherit'] }));
  const ends = calls.map((p) => once(p, 'exit'));
  await Promise.all(calls.map((p) => once(p.stdout, 'data')));
  held.close();
  assert.deepEqual((await Promise.all(ends)).map(([code]) => code), [0, 0, 0, 0]);
  assert.equal(readFileSync(`${started}.started`, 'utf8'), 'check\n');
  await m.checked();
});

// Source: spec of DIBS-343: one checking process at a time, also when a request outlives the hour, as on a Mac that slept.
test('a check does not ask while another one still runs', () => {
  const m = machine();
  const held = new DatabaseSync(join(m.home, 'update-check.lock'));
  held.exec('BEGIN EXCLUSIVE');
  m.check();
  assert.deepEqual(m.fetches(), []);
  held.close();
  m.check();
  assert.equal(m.fetches().length, 1);
});

// Source: the captain asked for a flag; spec of DIBS-343: dibs update auto|notify|off stores it, auto says it is not there yet, doctor has
// an update field that is no finding.
test('dibs update stores the mode, and doctor shows it without a finding', () => {
  const m = machine();
  m.write(known('0.4.2'));
  for (const mode of ['off', 'notify']) {
    const r = m.run(['update', mode]);
    assert.deepEqual([r.code, json({ ...r, code: r.code! }), m.state().mode], [0, { mode }, mode]);
  }
  for (const [args, message] of [[['auto'], /cannot update itself yet/], [[], /update needs notify or off/]] as const) {
    const r = m.run(['update', ...args]);
    assert.equal(r.code, 1);
    assert.match(errorJson({ ...r, code: r.code! }).message, message);
    assert.equal(m.state().mode, 'notify');
  }
  const r = m.run(['doctor']);
  const { update, findings } = json({ ...r, code: r.code! });
  assert.deepEqual([r.code, findings], [0, []]);
  assert.deepEqual(update, { mode: 'notify', current: '0.4.1', latest: '0.4.2', checked_at: new Date(m.state().checked_at).toISOString() });
});

// Source: spec of DIBS-343: the line names the update command of this install, and says when commands change.
test('the line names Homebrew for a Homebrew install, the skill when it is installed, and a change of commands', () => {
  const m = machine();
  m.write(known('0.5.0'));
  // The layout of Homebrew, short of its node_modules folder, under which Node refuses the sources these tests run.
  const cellar = join(scratch(), 'Cellar/dibs/0.4.1/libexec/lib/dibs-cli');
  mkdirSync(cellar, { recursive: true });
  mkdirSync(join(m.home, 'user/.claude/skills/dibs'), { recursive: true });
  copyFileSync(join(root, 'skills/dibs/SKILL.md'), join(m.home, 'user/.claude/skills/dibs/SKILL.md'));
  assert.equal(m.run(['list'], { pkg: packageOf('0.4.1', cellar), terminal: true }).stdout, `${LIST}
dibs 0.5.0 is out and changes how some commands behave, you have 0.4.1. To update: brew update && brew upgrade alexxbo/tap/dibs && dibs skill install
What changed: https://github.com/alexxbo/dibs/releases/tag/v0.5.0
`);
});
