// Intent (task DIBS-129, finding tests-4, and the standing rule to claim a device through dibs before using it): `npm run test:real`
// never boots or shuts down a device that somebody else holds in the registry this Mac's agents share, keeps that registry's limits,
// gives back what it took, and reports the first failure of a test. Here the suite runs as it is, on stand-in tools and a scratch registry.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { cli, cliPath, expectExit, json, scratch, stubLifecycle } from './helpers.ts';

const fixture = (name: string) => readFileSync(fileURLToPath(new URL(`./fixtures/${name}`, import.meta.url)), 'utf8');
const suite = fileURLToPath(new URL('./real/boot.test.ts', import.meta.url));
const PRO_MAX = '0F2816C9-13A9-4464-8CA0-C37A1E18013B'; // the newest shut-down iPhone of the fixture: the one the suite picks
const NEXT = 'C70AC810-E807-4904-851E-0BDBC7884C9B'; // the iPhone it picks when that one is held
const SIMULATOR = 'real simulator';

// A Mac with one shut-down phone AVD. The budget is fixed: the default is half of the memory of the machine the tests run on.
function machine(limits = 'memory_budget_gb: 18') {
  const home = scratch();
  writeFileSync(join(home, 'inventory.yaml'), `limits: {${limits}}\n`);
  mkdirSync(join(home, 'avd', 'Pixel_10.avd'), { recursive: true });
  writeFileSync(join(home, 'avd', 'Pixel_10.avd', 'config.ini'), fixture('avd/Pixel_10.config.ini'));
  const tools = stubLifecycle({
    simctl: JSON.parse(fixture('simctl-list.json')),
    capabilities: JSON.parse(fixture('capabilities.json')),
    xctrace: fixture('xctrace-devices.txt'),
    avds: ['Pixel_10'],
  });
  const env = { ...tools.env, ANDROID_AVD_HOME: join(home, 'avd') };
  const dibs = (...args: string[]) => cli(home, args, { env });
  const leases = async () => json(await dibs('list')).leases.map((l: { resource: string; owner_id: string }) => `${l.resource} ${l.owner_id}`).sort();
  const boots = () => tools.callLog().split('\n').filter((l) => /^xcrun simctl (boot|shutdown) |^emulator -avd /.test(l));

  // `xcrun` with a line of shell in front of the stand-in, for what only another process or a broken tool can do to the suite.
  const front = (script: string) => {
    const bin = scratch('dibs front ');
    writeFileSync(join(bin, 'xcrun'), `#!/bin/sh\n${script}\nexec "${join(tools.bin, 'xcrun')}" "$@"\n`);
    chmodSync(join(bin, 'xcrun'), 0o755);
    env.PATH = `${bin}:${env.PATH}`;
  };

  const runSuite = (only?: string) => {
    const e: NodeJS.ProcessEnv = { ...process.env, ...env, DIBS_HOME: home, MACHINE_HOME: home, DIBS_REAL_DEVICES: '1' };
    delete e.NODE_TEST_CONTEXT; // or the suite answers as a file of this run does, not as a run of its own
    const r = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', '--test', '--test-reporter=tap', ...(only ? [`--test-name-pattern=${only}`] : []), suite], { env: e, encoding: 'utf8', timeout: 120_000 });
    return { code: r.status, out: r.stdout + r.stderr };
  };
  return { home, env, dibs, leases, boots, front, runSuite };
}

test('real suite: a simulator and an AVD leased in the registry are left alone, and the suite gives back the one it takes', async () => {
  const m = machine();
  expectExit(await m.dibs('take', PRO_MAX, 'Pixel_10', '--run', 'other-agent'), 0);
  const r = m.runSuite();
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /# pass 1\n/, r.out);
  assert.match(r.out, /no shut-down phone AVD/);
  assert.deepEqual(m.boots(), [`xcrun simctl boot ${NEXT}`, `xcrun simctl shutdown ${NEXT}`]);
  assert.deepEqual(await m.leases(), [`${PRO_MAX} other-agent`, 'Pixel_10 other-agent'].sort());
});

test('real suite: the limits of inventory.yaml skip both boots', async () => {
  const m = machine('memory_budget_gb: 1');
  const r = m.runSuite();
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /# skipped 2\n/, r.out);
  assert.deepEqual(m.boots(), []);
  assert.deepEqual(await m.leases(), []);
});

test('real suite: a device leased between the list and the take is skipped as busy', async () => {
  const m = machine();
  const lists = join(scratch(), 'lists');
  // The second `simctl list -j` is the one of the take: the first was the list the suite picked the device from.
  m.front(`if [ "$*" = "simctl list -j" ]; then
  echo x >> "${lists}"
  [ $(wc -l < "${lists}") -eq 2 ] && "${process.execPath}" "${cliPath}" take ${PRO_MAX} --run other-agent > /dev/null
fi`);
  const r = m.runSuite(SIMULATOR);
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /# SKIP .*busy/, r.out);
  assert.deepEqual(m.boots(), []);
  assert.deepEqual(await m.leases(), [`${PRO_MAX} other-agent`]);
});

test('real suite: a give that fails does not hide why the test failed', () => {
  const m = machine();
  // simctl says it booted and did not; the shutdown of the give then fails as well.
  m.front(`[ "$2" = boot ] && exit 0\n[ "$2" = shutdown ] && { echo "stand-in: shutdown refused" >&2; exit 1; }`);
  const r = m.runSuite(SIMULATOR);
  assert.equal(r.code, 1, r.out);
  assert.match(r.out, /error: \|-\n +the simulator is not booted after take --boot\n/, r.out);
});
