// Real-device suite, run only on request: `npm run test:real` (sets DIBS_REAL_DEVICES=1). It boots one real simulator and
// one real emulator of this Mac through dibs and shuts each down again. Intent (SCR-197, part 4): `take --boot` leaves a
// device ready, `give` shuts down what dibs booted and nothing else. Never part of `npm test`, whose glob is test/*.test.ts.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const requested = process.env.DIBS_REAL_DEVICES === '1';
const cliPath = fileURLToPath(new URL('../../src/cli.ts', import.meta.url));
const home = mkdtempSync(join(tmpdir(), 'dibs real '));

const dibs = (...args: string[]) => {
  const r = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', cliPath, ...args], {
    env: { ...process.env, DIBS_HOME: home, MACHINE_HOME: home },
    encoding: 'utf8',
    timeout: 600_000,
  });
  return { code: r.status, out: r.stdout ? JSON.parse(r.stdout) : null, err: r.stderr };
};
const tool = (cmd: string, ...args: string[]) => spawnSync(cmd, args, { encoding: 'utf8', timeout: 30_000 });
const have = (cmd: string, ...args: string[]) => tool(cmd, ...args).status === 0;

type Dev = { id: string; platform: string; type: string; state: string; class: string | null; lease: unknown };
const free = (class_: string): Dev | undefined => {
  const r = dibs('devices');
  return (r.out?.devices as Dev[] | undefined)?.find((d) => d.class === class_ && d.type === 'sim' && d.state === 'shutdown' && !d.lease);
};

test('real simulator: take --boot boots a shut-down iPhone, give shuts it down', { skip: !requested || !have('xcrun', 'simctl', 'help') }, (t) => {
  const d = free('ios:iphone');
  if (!d) return t.skip('no shut-down iPhone simulator');
  try {
    const r = dibs('take', d.id, '--boot', '--run', 'real-ios');
    assert.equal(r.code, 0, r.err);
    const state = () => (JSON.parse(tool('xcrun', 'simctl', 'list', 'devices', '-j').stdout).devices as Record<string, { udid: string; state: string }[]>);
    const find = () => Object.values(state()).flat().find((x) => x.udid === d.id)!;
    assert.equal(find().state, 'Booted');
  } finally {
    const g = dibs('give', '--run', 'real-ios');
    assert.equal(g.code, 0, g.err);
  }
  const after = Object.values(JSON.parse(tool('xcrun', 'simctl', 'list', 'devices', '-j').stdout).devices as Record<string, { udid: string; state: string }[]>).flat().find((x) => x.udid === d.id)!;
  assert.equal(after.state, 'Shutdown');
});

test('real emulator: take --boot --headless starts an AVD on an even console port and give ends it', { skip: !requested || !have('adb', 'version') }, (t) => {
  const d = free('android:phone');
  if (!d) return t.skip('no shut-down phone AVD');
  let serial = '';
  try {
    const r = dibs('take', d.id, '--boot', '--headless', '--run', 'real-android');
    assert.equal(r.code, 0, r.err);
    serial = r.out.booted[0].serial;
    const port = Number(serial.replace('emulator-', ''));
    assert.ok(port >= 5554 && port <= 5682 && port % 2 === 0, serial);
    assert.equal(tool('adb', '-s', serial, 'shell', 'getprop', 'sys.boot_completed').stdout.trim(), '1');
    assert.equal(tool('adb', '-s', serial, 'emu', 'avd', 'name').stdout.split('\n')[0]!.trim(), d.id);
  } finally {
    const g = dibs('give', '--run', 'real-android');
    assert.equal(g.code, 0, g.err);
  }
  for (let i = 0; i < 30 && tool('adb', 'devices').stdout.includes(serial); i++) spawnSync('sleep', ['1']);
  assert.ok(!tool('adb', 'devices').stdout.includes(serial));
});
