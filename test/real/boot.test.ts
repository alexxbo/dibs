// Real-device suite, run only on request: `npm run test:real` (sets DIBS_REAL_DEVICES=1). It boots one real simulator and
// one real emulator of this Mac through dibs and shuts each down again. Intent: `take --boot` leaves a
// device ready, `give` shuts down what dibs booted and nothing else. Never part of `npm test`, whose glob is test/*.test.ts.
//
// The only tests that use the registry of the person who runs them (DIBS_HOME, MACHINE_HOME, else ~/.machine) and no scratch home:
// the devices are real and shared, and only that registry knows who holds them, which boots are under way and what the limits are.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { test, type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';

const requested = process.env.DIBS_REAL_DEVICES === '1';
const cliPath = fileURLToPath(new URL('../../src/cli.ts', import.meta.url));

const dibs = (...args: string[]) => {
  const r = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', cliPath, ...args], {
    encoding: 'utf8',
    timeout: 600_000,
  });
  return { code: r.status, out: r.stdout ? JSON.parse(r.stdout) : null, err: r.stderr };
};
const tool = (cmd: string, ...args: string[]) => spawnSync(cmd, args, { encoding: 'utf8', timeout: 30_000 });
const have = (cmd: string, ...args: string[]) => tool(cmd, ...args).status === 0;

type Dev = { id: string; udid?: string; avd?: string; platform: string; type: string; state: string; class: string | null; lease: unknown };
const free = (class_: string): Dev | undefined => {
  const r = dibs('devices');
  assert.equal(r.code, 0, r.err);
  return (r.out.devices as Dev[]).find((d) => d.class === class_ && d.type === 'sim' && d.state === 'shutdown' && !d.lease);
};

// Busy (2), booted without a lease (6) and over the cap or the memory budget (14) say this Mac has no device to spare now.
const NOT_NOW = [2, 6, 14];

// Leases and boots `id` under a run id of this call, so no other holder can be given back with it, runs `body` and gives the lease back.
function held(t: TestContext, id: string, flags: string[], body: (booted: { serial: string | null }) => void): boolean {
  const run = `real-suite-${process.pid}-${Date.now()}`;
  const taken = dibs('take', id, '--boot', ...flags, '--run', run);
  if (NOT_NOW.includes(taken.code!)) {
    t.skip(taken.err.trim());
    return false;
  }
  assert.equal(taken.code, 0, taken.err);
  // A suite that is killed leaves its lease, which only `dibs give --run <this id>` ends.
  t.diagnostic(`leased ${id} as --run ${run}`);
  let given: ReturnType<typeof dibs> | undefined;
  try {
    body(taken.out.booted[0]);
  } finally {
    given = dibs('give', '--run', run);
    if (given.code !== 0) t.diagnostic(`give --run ${run} failed: ${given.err.trim()}`);
  }
  assert.equal(given.code, 0, given.err);
  return true;
}

const simulator = (udid: string) =>
  Object.values(JSON.parse(tool('xcrun', 'simctl', 'list', 'devices', '-j').stdout).devices as Record<string, { udid: string; state: string }[]>).flat().find((x) => x.udid === udid)!;

test('real simulator: take --boot boots a shut-down iPhone, give shuts it down', { skip: !requested || !have('xcrun', 'simctl', 'help') }, (t) => {
  const d = free('ios:iphone');
  if (!d) return t.skip('no shut-down iPhone simulator');
  if (!held(t, d.id, [], () => assert.equal(simulator(d.udid!).state, 'Booted', 'the simulator is not booted after take --boot'))) return;
  assert.equal(simulator(d.udid!).state, 'Shutdown');
});

test('real emulator: take --boot --headless starts an AVD on an even console port and give ends it', { skip: !requested || !have('adb', 'version') }, (t) => {
  const d = free('android:phone');
  if (!d) return t.skip('no shut-down phone AVD');
  let serial = '';
  const ran = held(t, d.id, ['--headless'], (booted) => {
    serial = booted.serial!;
    const port = Number(serial.replace('emulator-', ''));
    assert.ok(port >= 5554 && port <= 5682 && port % 2 === 0, serial);
    assert.equal(tool('adb', '-s', serial, 'shell', 'getprop', 'sys.boot_completed').stdout.trim(), '1');
    assert.equal(tool('adb', '-s', serial, 'emu', 'avd', 'name').stdout.split('\n')[0]!.trim(), d.avd);
  });
  if (!ran) return;
  for (let i = 0; i < 30 && tool('adb', 'devices').stdout.includes(serial); i++) spawnSync('sleep', ['1']);
  assert.ok(!tool('adb', 'devices').stdout.includes(serial));
});
