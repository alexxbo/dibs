import { before, test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { appendFileSync, chmodSync, copyFileSync, cpSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { cliHome, errorJson, json, scratch, stubTools, until } from './helpers.ts';

const root = fileURLToPath(new URL('..', import.meta.url));
const STAND_IN = new URL('./fixtures/formula-fetch.ts', import.meta.url).href;
const TOOLS = stubTools({}).env;
const DAY = 86_400_000;
const HOUR = 3_600_000;
const OLD_SKILL = join(root, 'test/fixtures/released-skills/v0.4.2');
// No process has this id: macOS stops at 99998.
const GONE = 999_999;
const skillText = (dir: string) => readFileSync(join(dir, 'SKILL.md'), 'utf8');
const SHIPPED = join(root, 'skills/dibs');

// The compiled package, as a release carries it: an install switches to dist/, which Node runs without type stripping.
let built: string;
before(() => {
  built = scratch('dibs built ');
  execFileSync(join(root, 'node_modules/.bin/tsc'), ['-p', join(root, 'tsconfig.build.json'), '--outDir', join(built, 'dist')]);
});

function packageOf(version: string) {
  const dir = join(scratch('dibs package '), 'package');
  cpSync(built, dir, { recursive: true });
  cpSync(join(root, 'skills'), join(dir, 'skills'), { recursive: true });
  cpSync(join(root, 'node_modules/yaml'), join(dir, 'node_modules/yaml'), { recursive: true });
  const manifest = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ ...manifest, version }));
  return realpathSync(dir);
}

// A published release: its tarball, and the formula that the release workflow fills for it. `edit` changes the package first.
function release(version: string, edit: (dir: string) => void = () => {}) {
  const dir = packageOf(version);
  edit(dir);
  const out = scratch('dibs release ');
  const tarball = join(out, `dibs-cli-${version}.tgz`);
  execFileSync('/usr/bin/tar', ['-czf', tarball, '-C', join(dir, '..'), 'package']);
  const formula = join(out, 'dibs.rb');
  copyFileSync(join(root, 'packaging/dibs.rb'), formula);
  execFileSync(join(root, 'scripts/update-formula.sh'), [formula, version, createHash('sha256').update(readFileSync(tarball)).digest('hex')]);
  return { DIBS_TEST_FORMULA: formula, DIBS_TEST_TARBALL: tarball };
}

type Release = ReturnType<typeof release>;

// A computer with dibs 0.4.1 installed and one published release.
function machine(published: Release, installed = packageOf('0.4.1')) {
  const home = cliHome('ports: {from: 19600, to: 19600}\npools: {build: 1}\n');
  const user = join(home, 'user');
  const store = join(user, 'Library/Application Support/dibs');
  const log = join(scratch(), 'fetches.log');
  let publishedNow = published;
  const env = () => ({
    ...process.env, ...TOOLS, HOME: user, DIBS_HOME: home, MACHINE_HOME: home, MACHINE_POOLS_HELD: '', CI: '', DIBS_NO_UPDATE_CHECK: '',
    NODE_OPTIONS: `--import=${STAND_IN}`, DIBS_TEST_FETCHES: log, ...publishedNow,
  });
  const exec = (args: string[], terminal = false, extra: Record<string, string> = {}) => {
    // script(1) gives the command a real terminal and puts both of its streams on stdout.
    const [bin, ...rest] = [...(terminal ? ['/usr/bin/script', '-q', '/dev/null'] : []), process.execPath, ...args];
    const r = spawnSync(bin!, rest, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], env: { ...env(), ...extra } });
    return { code: r.status!, stdout: r.stdout.replace('^D\b\b', '').replaceAll('\r\n', '\n'), stderr: r.stderr };
  };
  const cli = join(installed, 'dist/bin.js');
  const run = (args: string[], terminal?: boolean, extra?: Record<string, string>) => exec([cli, ...args], terminal, extra);
  const version = () => run(['--version']).stdout.trim();
  const state = () => JSON.parse(readFileSync(join(home, 'update.json'), 'utf8'));
  const write = (s: object) => writeFileSync(join(home, 'update.json'), JSON.stringify(s));
  // The detached process of a command, run here to its end.
  const check = (code = 0) => assert.equal(exec([join(installed, 'dist/update.js'), '--check', home]).code, code);
  // As if this computer had first seen the release a day earlier.
  const aDayLater = () => {
    const file = join(store, 'seen.json');
    const seen = JSON.parse(readFileSync(file, 'utf8'));
    writeFileSync(file, JSON.stringify({ ...seen, at: seen.at - DAY }));
  };
  const fetched = () => (existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n').map((l) => JSON.parse(l).url) : []);
  const publish = (next: Release) => (publishedNow = next);
  const skillDir = (kind: 'agents' | 'claude') => join(user, `.${kind}/skills/dibs`);
  // A check that has just succeeded, so that no command starts one behind the test.
  const quiet = (mode: string) => write({ mode, checked_at: Date.now(), tried_at: Date.now() });
  return { home, user, store, run, version, state, write, check, aDayLater, fetched, publish, skillDir, quiet, installed };
}

const line = (to: string, from: string, skill = false) => `
dibs${skill ? ' and its agent skill are' : ' is'} now ${to} (was ${from}).
What changed: https://github.com/alexxbo/dibs/releases/tag/v${to}
`;
const LIST = '{\n  "leases": [],\n  "pools": []\n}\n';

let next: Release;
let changing: Release;
before(() => {
  next = release('0.4.2');
  changing = release('0.5.0');
});

// Source: the captain asked for auto update of dibs; approved plan of self-update: dibs downloads the release and switches to it without
// Homebrew; dibs update installs now, also a release that changes commands.
test('dibs update installs the published release, which the installed command then runs', () => {
  const m = machine(changing);
  m.quiet('notify');
  const r = m.run(['update']);
  assert.deepEqual([r.code, json(r), r.stderr], [0, { mode: 'notify', from: '0.4.1', to: '0.5.0', state: 'updated' }, '']);
  assert.equal(m.version(), '0.5.0');
  assert.equal(m.fetched().at(-1), 'https://github.com/alexxbo/dibs/releases/download/v0.5.0/dibs-cli-0.5.0.tgz');
  const again = m.run(['update']);
  assert.deepEqual(json(again), { mode: 'notify', from: '0.5.0', to: '0.5.0', state: 'current' });
  // The answer of dibs update has said it: no line follows in the terminal.
  assert.equal(m.run(['list'], true).stdout, LIST);
});

// Source: spec of self-update: the file of the release is checked against the sha256 of the formula, and runs --version before the switch.
test('a release with another checksum, or one that does not start, is not installed', () => {
  const tampered = release('0.4.2');
  appendFileSync(tampered.DIBS_TEST_TARBALL, 'x');
  const broken = release('0.4.2', (dir) => writeFileSync(join(dir, 'dist/cli.js'), 'not javascript {'));
  for (const [published, message] of [[tampered, /has sha256 .* nothing is installed/], [broken, /does not start .* nothing is installed/]] as const) {
    const m = machine(published);
    m.quiet('notify');
    const r = m.run(['update']);
    assert.equal(r.code, 1);
    assert.match(errorJson(r).message, message);
    assert.equal(m.version(), '0.4.1');
    const versions = join(m.store, 'versions');
    assert.deepEqual(existsSync(versions) ? readdirSync(versions) : [], []);
  }
});

// Source: spec of self-update: no switch while leases, pool_slots or open_calls have a row; dibs update waits and names the holders; the
// version that waits is switched on after the last give; one line in a terminal after the update.
test('a release waits for the last give, and the terminal then hears of the update once', () => {
  const m = machine(next);
  m.quiet('notify');
  assert.equal(m.run(['take', 'port', '--run', 'e2e']).code, 0);
  const r = m.run(['update']);
  const { holders, ...answer } = json(r);
  assert.deepEqual([r.code, answer], [0, { mode: 'notify', from: '0.4.1', to: '0.4.2', state: 'waiting' }]);
  assert.deepEqual(holders.leases.map((l: { resource: string; owner_id: string }) => [l.resource, l.owner_id]), [['port:19600', 'e2e']]);
  // It is on its way: no line asks to update.
  m.write({ ...m.state(), latest: '0.4.2' });
  assert.equal(m.run(['list'], true).stdout.includes('is out'), false);
  assert.equal(m.version(), '0.4.1');
  // The give is not in a terminal, as from an agent: the line stays for the next one.
  assert.equal(m.run(['give', '--run', 'e2e']).stderr, '');
  assert.equal(m.version(), '0.4.2');
  assert.equal(m.run(['list'], true).stdout, LIST + line('0.4.2', '0.4.1'));
  assert.equal(m.run(['list'], true).stdout, LIST);
});

// Source: spec of self-update: a pool slot holds the switch back too.
test('a release waits for the slot of a pool', () => {
  const m = machine(next);
  m.quiet('notify');
  const r = m.run(['run', '--pool', 'build', '--', process.execPath, join(m.installed, 'dist/bin.js'), 'update']);
  const answer = json(r);
  assert.deepEqual([r.code, answer.state, answer.holders.pools.map((s: { pool: string }) => s.pool)], [0, 'waiting', ['build']]);
  // The run has ended and freed its slot.
  assert.equal(m.version(), '0.4.2');
});

// Source: spec of self-update: off asks and installs nothing; a version that dibs update left waiting must not arrive after off.
test('dibs update off cancels a release that waits', () => {
  const m = machine(next);
  m.quiet('notify');
  m.run(['take', 'port', '--run', 'e2e']);
  assert.equal(json(m.run(['update'])).state, 'waiting');
  m.run(['update', 'off']);
  m.run(['give', '--run', 'e2e']);
  m.run(['update', 'notify']);
  assert.equal(m.run(['list']).code, 0);
  assert.equal(m.version(), '0.4.1');
});

// Source: spec of self-update: dibs update installs now, and the version that waits is switched on after the last give. off stops the
// look for versions, not what a person asks for.
test('dibs update still installs what a person asks for while the mode is off', () => {
  const m = machine(next);
  m.quiet('off');
  m.run(['take', 'port', '--run', 'e2e']);
  assert.equal(json(m.run(['update'])).state, 'waiting');
  m.run(['give', '--run', 'e2e']);
  assert.equal(m.version(), '0.4.2');
  assert.equal(m.run(['list'], true).stdout, LIST + line('0.4.2', '0.4.1'));
});

// Source: spec of self-update: auto installs only 24 h after this computer saw the version, and only when the first two numbers stay.
test('auto installs a fix a day after it saw it, and leaves a release that changes commands to a person', () => {
  const m = machine(next);
  m.write({ mode: 'auto' });
  m.check();
  assert.equal(m.version(), '0.4.1');
  // The wait is counted from no later than the check, or the check of the next day would find it not over.
  assert.ok(JSON.parse(readFileSync(join(m.store, 'seen.json'), 'utf8')).at <= m.state().checked_at);
  // A fix installs itself: there is nothing to tell a person yet.
  assert.equal(m.run(['list'], true).stdout, LIST);
  m.aDayLater();
  m.check();
  assert.equal(m.version(), '0.4.2');
  assert.equal(m.run(['list'], true).stdout, LIST + line('0.4.2', '0.4.1'));

  m.publish(changing);
  m.check();
  m.aDayLater();
  m.check();
  assert.equal(m.version(), '0.4.2');
  assert.equal(m.run(['list'], true).stdout, `${LIST}
dibs 0.5.0 is out and changes how some commands behave, so it waits for you.
What changed: https://github.com/alexxbo/dibs/releases/tag/v0.5.0
To install it: dibs update
`);
});

// Source: the approved default of self-update: notify by default only tells; the person turns auto update on.
test('without auto, a day changes nothing', () => {
  const m = machine(next);
  m.check();
  m.aDayLater();
  m.check();
  assert.equal(m.version(), '0.4.1');
  assert.deepEqual(m.fetched().filter((url: string) => url.endsWith('.tgz')), []);
});

// Source: spec of self-update: the automatic install needs no lease; a downloaded version is switched on after the last give.
test('auto waits for a lease, and no longer installs once it is turned back to notify', () => {
  for (const [mode, after] of [['auto', '0.4.2'], ['notify', '0.4.1']] as const) {
    const m = machine(next);
    m.write({ mode: 'auto' });
    m.check();
    m.aDayLater();
    m.run(['take', 'port', '--run', 'e2e']);
    m.check();
    assert.equal(m.version(), '0.4.1');
    m.run(['update', mode]);
    m.run(['give', '--run', 'e2e']);
    assert.equal(m.version(), after, mode);
  }
});

// Source: spec of self-update: auto installs only in mode auto. notify can be answered while auto is between its download and the
// switch, which leaves the release waiting: the state is written here as that leaves it.
test('a release that auto left waiting is not installed once the mode is notify', () => {
  const m = machine(next);
  m.write({ mode: 'auto' });
  m.check();
  m.aDayLater();
  m.run(['take', 'port', '--run', 'e2e']);
  m.check();
  m.write({ ...m.state(), mode: 'notify' });
  m.run(['give', '--run', 'e2e']);
  assert.equal(m.version(), '0.4.1');
});

// Source: spec of self-update: the check runs in a detached process after a command; auto installs from there.
test('the check that a command starts installs the fix', async () => {
  const m = machine(next);
  m.write({ mode: 'auto' });
  m.check();
  m.aDayLater();
  m.write({ mode: 'auto' });
  assert.equal(m.run(['list']).code, 0);
  await until('the switch', () => existsSync(join(m.store, 'current')));
  assert.equal(m.version(), '0.4.2');
});

// Source: spec of self-update: bin takes the downloaded code if it is newer than the installed one, else, or when it does not load, its own.
test('the installed command runs itself when the download does not load or is older', () => {
  const m = machine(next);
  m.quiet('notify');
  m.run(['update']);
  writeFileSync(join(m.store, 'versions/0.4.2/dist/cli.js'), 'not javascript {');
  const r = m.run(['list']);
  assert.deepEqual([r.code, r.stdout], [0, LIST]);
  assert.equal(m.version(), '0.4.1');
  // As after brew upgrade to a later release than the one dibs had downloaded.
  const upgraded = machine(next, packageOf('0.4.3'));
  cpSync(m.store, upgraded.store, { recursive: true, verbatimSymlinks: true });
  cpSync(join(packageOf('0.4.2'), 'dist/cli.js'), join(upgraded.store, 'versions/0.4.2/dist/cli.js'));
  assert.equal(upgraded.version(), '0.4.3');
});

// Source: the captain asked for auto update of the skill too; spec of self-update: a folder whose text a release wrote is updated, an edited
// one, a link and an absent one stay. The fixtures are the skill folders of the releases.
test('an update brings each skill folder that a release wrote, and touches no other', () => {
  for (const version of readdirSync(join(root, 'test/fixtures/released-skills'))) {
    const m = machine(next);
    m.quiet('notify');
    const old = join(root, 'test/fixtures/released-skills', version);
    cpSync(old, m.skillDir('agents'), { recursive: true });
    writeFileSync(join(m.skillDir('agents'), '.DS_Store'), 'finder');
    cpSync(old, m.skillDir('claude'), { recursive: true });
    appendFileSync(join(m.skillDir('claude'), 'SKILL.md'), 'My own rule.\n');
    const edited = skillText(m.skillDir('claude'));
    m.run(['update']);
    assert.equal(skillText(m.skillDir('agents')), skillText(SHIPPED), version);
    assert.deepEqual(readdirSync(m.skillDir('agents')).sort(), readdirSync(SHIPPED).sort(), version);
    assert.equal(skillText(m.skillDir('claude')), edited, version);
    assert.deepEqual(readdirSync(join(m.user, '.agents/skills')), ['dibs'], version);
  }
});

test('an update creates no skill folder and follows no link', () => {
  const m = machine(next);
  m.quiet('notify');
  const elsewhere = scratch();
  const old = OLD_SKILL;
  cpSync(old, elsewhere, { recursive: true });
  mkdirSync(join(m.user, '.claude/skills'), { recursive: true });
  symlinkSync(elsewhere, m.skillDir('claude'));
  m.run(['update']);
  assert.equal(existsSync(m.skillDir('agents')), false);
  assert.equal(lstatSync(m.skillDir('claude')).isSymbolicLink(), true);
  assert.equal(skillText(elsewhere), skillText(old));
});

// Source: spec of self-update: a folder that matches the record of dibs skill install is updated; the whole folder is compared, since the
// skill has more than one file.
test('a folder that dibs skill install wrote is updated, one with an edit beside SKILL.md is not', () => {
  const installed = packageOf('0.4.1');
  writeFileSync(join(installed, 'skills/dibs/SKILL.md'), '# a skill that only this install ships\n');
  for (const [edit, expected] of [[false, skillText(SHIPPED)], [true, '# a skill that only this install ships\n']] as const) {
    const m = machine(next, installed);
    m.quiet('notify');
    assert.equal(m.run(['skill', 'install']).code, 0);
    if (edit) appendFileSync(join(m.skillDir('agents'), 'expo.md'), 'My own rule.\n');
    m.run(['update']);
    assert.equal(skillText(m.skillDir('agents')), expected);
    assert.equal(skillText(m.skillDir('claude')), skillText(SHIPPED));
  }
});

// Source: spec of self-update: the code of an update lives outside $DIBS_HOME, where sandboxed agents write.
test('an update writes no code into the registry folder', () => {
  const m = machine(next);
  m.quiet('notify');
  m.run(['update']);
  assert.deepEqual(readdirSync(m.home, { recursive: true }).filter((f) => String(f).endsWith('.js') && !String(f).startsWith('user')), []);
});

// Source: approved plan of self-update: a day passes so that a bad release can be replaced before it arrives.
test('a release replaced under its version waits its own day, and the content taken down is never installed', () => {
  const replaced = release('0.4.2', (dir) => appendFileSync(join(dir, 'skills/dibs/SKILL.md'), 'Replaced.\n'));
  const m = machine(next);
  m.write({ mode: 'auto' });
  m.check();
  m.aDayLater();
  m.publish(replaced);
  m.check();
  assert.equal(m.version(), '0.4.1');
  // Also one that was downloaded and waits for a lease.
  m.aDayLater();
  m.run(['take', 'port', '--run', 'e2e']);
  m.check();
  m.publish(next);
  m.check();
  m.run(['give', '--run', 'e2e']);
  assert.equal(m.version(), '0.4.1');
  m.run(['update']);
  assert.equal(skillText(join(m.store, 'versions/0.4.2/skills/dibs')), skillText(SHIPPED));
});

// Source: approved plan of self-update: what a check could not do is tried again after an hour, not after a day.
test('an automatic install that fails is tried again after an hour', async () => {
  const m = machine(next);
  m.write({ mode: 'auto' });
  m.check();
  m.aDayLater();
  m.write({ ...m.state(), checked_at: Date.now() - DAY, tried_at: Date.now() - DAY });
  m.publish({ ...next, DIBS_TEST_TARBALL: '' });
  m.check(1);
  assert.equal(m.version(), '0.4.1');
  m.publish(next);
  m.write({ ...m.state(), tried_at: Date.now() - HOUR });
  m.run(['list']);
  await until('the switch', () => existsSync(join(m.store, 'current')));
});

// Source: approved plan of self-update: the version that waits is switched on after the last give. The variable and CI stop the
// look for versions, as off does.
test('a release that waits is switched on by a give that asks for no versions', () => {
  const m = machine(next);
  m.quiet('notify');
  m.run(['take', 'port', '--run', 'e2e']);
  m.run(['update']);
  assert.equal(m.run(['give', '--run', 'e2e'], false, { DIBS_NO_UPDATE_CHECK: '1' }).code, 0);
  assert.equal(m.version(), '0.4.2');
});

// Source: the captain asked for auto update of the skill too. pending.json and the folder left by the first rename are written
// here as a process killed between the switch and the end of the skill folders leaves them.
test('an update that was killed after the switch brings the skill folders with the next command', () => {
  const m = machine(next);
  m.quiet('notify');
  m.run(['update']);
  cpSync(OLD_SKILL, `${m.skillDir('agents')}.old-${GONE}`, { recursive: true });
  cpSync(OLD_SKILL, m.skillDir('claude'), { recursive: true });
  writeFileSync(join(m.store, 'pending.json'), JSON.stringify({ version: '0.4.2', by: 'person', home: m.home, from: '0.4.1' }));
  assert.equal(m.run(['list'], true).stdout, LIST + line('0.4.2', '0.4.1', true));
  assert.equal(skillText(m.skillDir('agents')), skillText(SHIPPED));
  assert.equal(skillText(m.skillDir('claude')), skillText(SHIPPED));
  assert.deepEqual(readdirSync(join(m.user, '.agents/skills')), ['dibs']);
});

// Source: the captain asked for auto update of the skill too.
test('a skill folder that cannot be written holds back no other and is updated once it can be', () => {
  const m = machine(next);
  m.quiet('notify');
  for (const kind of ['agents', 'claude'] as const) cpSync(OLD_SKILL, m.skillDir(kind), { recursive: true });
  const locked = join(m.user, '.agents/skills');
  chmodSync(locked, 0o500);
  try {
    m.run(['update']);
    assert.equal(skillText(m.skillDir('agents')), skillText(OLD_SKILL));
    assert.equal(skillText(m.skillDir('claude')), skillText(SHIPPED));
  } finally {
    chmodSync(locked, 0o700);
  }
  m.run(['list']);
  assert.equal(skillText(m.skillDir('agents')), skillText(SHIPPED));
  // As after a copy of a released skill comes back, such as from a backup.
  rmSync(m.skillDir('agents'), { recursive: true });
  cpSync(OLD_SKILL, m.skillDir('agents'), { recursive: true });
  assert.equal(json(m.run(['update'])).state, 'current');
  assert.equal(skillText(m.skillDir('agents')), skillText(SHIPPED));
});

// Source: spec of self-update: what an interrupted update left is cleared, by the one process that holds the update lock. The
// other temporary files belong to writers without that lock, and a live process may be writing its skill folder.
test('an update clears what a killed one left, and nothing that another process may be writing', () => {
  const m = machine(next);
  m.quiet('notify');
  cpSync(OLD_SKILL, m.skillDir('agents'), { recursive: true });
  cpSync(OLD_SKILL, `${m.skillDir('agents')}.tmp-${process.pid}`, { recursive: true });
  mkdirSync(join(m.store, `versions/0.4.2.tmp-${GONE}`), { recursive: true });
  for (const name of [`current.tmp-${GONE}`, `skills.json.tmp-${GONE}`, `seen.json.tmp-${GONE}`]) writeFileSync(join(m.store, name), '');
  m.run(['update']);
  assert.deepEqual(readdirSync(join(m.store, 'versions')), ['0.4.2']);
  assert.deepEqual(readdirSync(m.store).filter((n) => n.includes('.tmp-')).sort(), [`seen.json.tmp-${GONE}`, `skills.json.tmp-${GONE}`]);
  assert.deepEqual(readdirSync(join(m.user, '.agents/skills')).sort(), ['dibs', `dibs.tmp-${process.pid}`]);
});

// Source: spec of self-update: the installed code runs when the download does not load, not after it has run the command.
test('a download that fails after its command has run does not run it again', () => {
  const m = machine(next);
  m.quiet('notify');
  m.run(['update']);
  appendFileSync(join(m.store, 'versions/0.4.2/dist/cli.js'), '\nthrow new Error("late failure");\n');
  const r = m.run(['list']);
  assert.deepEqual([r.code, r.stdout], [1, LIST]);
});

// Source: the captain asked for auto update of dibs: a person who runs dibs update and gets no update is told why.
test('a failed dibs update names the address and the cause', () => {
  const formula = 'https://raw.githubusercontent.com/alexxbo/homebrew-tap/main/Formula/dibs.rb';
  for (const [change, cause] of [
    [{ DIBS_TEST_FORMULA: '' }, 'getaddrinfo ENOTFOUND raw.githubusercontent.com'],
    [{ DIBS_TEST_STATUS: '503' }, 'HTTP 503'],
  ] as const) {
    const m = machine(next);
    m.quiet('notify');
    const r = m.run(['update'], false, change);
    assert.deepEqual([r.code, errorJson(r).message], [1, `could not download ${formula}: ${cause}`]);
  }
});
