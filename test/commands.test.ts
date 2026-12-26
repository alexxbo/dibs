import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { MachineError } from '../src/errors.ts';
import { takeWaiting, type Lease } from '../src/registry.ts';
import { cli, cliHome, errorJson, expectExit, INVENTORY_YAML, json, scratch, stubTools, until, watched } from './helpers.ts';

const lease = { resource: 'x' } as Lease;
const busy = () => new MachineError('busy', 'busy');

// Source: "take --wait <seconds> that retries without a queue".
test('takeWaiting retries only busy and a locked registry, until the time is up, and returns on the first success', async () => {
  let t = 0;
  const sleeps: number[] = [];
  const sleep = async (ms: number) => void (sleeps.push(ms), (t += ms));
  let n = 0;
  const got = await takeWaiting(() => (++n < 3 ? (() => { throw busy(); })() : [lease]), 10, sleep, () => t);
  assert.deepEqual([got.length, n, sleeps], [1, 3, [1000, 1000]]);

  let locks = 0;
  assert.equal((await takeWaiting(() => { if (++locks < 2) throw new MachineError('registry-locked', 'locked'); return [lease]; }, 10, async () => {}, () => 0)).length, 1);

  await assert.rejects(takeWaiting(() => { throw busy(); }, 2, sleep, () => t), (e: MachineError) => e.code === 'busy');
  assert.equal(t, 2000 + 2000, 'gave up at the deadline');

  let probes = 0;
  await assert.rejects(takeWaiting(() => { probes++; throw new MachineError('probe-failed', 'x'); }, 10, sleep, () => t), (e: MachineError) => e.code === 'probe-failed');
  assert.equal(probes, 1);
  assert.equal(await takeWaiting(() => [lease], 0, sleep, () => t).then((l) => l.length), 1, 'no wait asked, one try');
});

test('CLI: take --wait gets the device once its holder gives it back, and gives up with busy and the holder otherwise', async () => {
  const home = cliHome();
  const { env } = stubTools({});
  expectExit(await cli(home, ['take', 'phone', '--run', '1'], { env }), 0);

  const quick = await cli(home, ['take', 'phone', '--run', '2', '--wait', '1'], { env });
  expectExit(quick, 2);
  assert.equal(errorJson(quick).detail[0].owner_id, '1');

  const waiting = watched(home, ['take', 'phone', '--run', '2', '--wait', '60'], { env });
  await until('the second take is refused and waits', () => waiting.refused() > 0);
  expectExit(await cli(home, ['give', '--run', '1'], { env }), 0);
  const got = await waiting.ended;
  expectExit(got, 0);
  assert.equal(json(got).leases[0].owner_id, '2');
});

test('CLI: two waiters for one released device: one wins, the other waits on until the winner gives it back, no queue order is promised', async () => {
  const home = cliHome();
  const { env } = stubTools({});
  expectExit(await cli(home, ['take', 'phone', '--run', '1'], { env }), 0);
  const waiters = ['a', 'b'].map((run) => ({ run, ...watched(home, ['take', 'phone', '--run', run, '--wait', '60'], { env }) }));
  await until('both takes are refused and wait', () => waiters.every((w) => w.refused() > 0));
  expectExit(await cli(home, ['give', '--run', '1'], { env }), 0);
  const winner = await Promise.race(waiters.map((w) => w.ended.then((r) => (expectExit(r, 0), w))));
  const other = waiters.find((w) => w !== winner)!;
  const before = other.refused();
  await until('the other take is refused again', () => other.refused() > before);
  expectExit(await cli(home, ['give', '--run', winner.run], { env }), 0);
  const got = await other.ended;
  expectExit(got, 0);
  assert.equal(json(got).leases[0].owner_id, other.run);
});

// Source: "Add env [--format json|sh] printing one owner's devices and ports".
test('CLI: env prints the devices and ports of one owner as JSON and as shell exports', async () => {
  const yaml = INVENTORY_YAML + '  - {id: my-phone, platform: android, type: physical, serial: R5CT12}\n';
  const home = cliHome(yaml);
  const { env } = stubTools({});
  expectExit(await cli(home, ['take', 'phone', 'my-phone', 'port', 'port+4000', '--run', '1'], { env }), 0);
  expectExit(await cli(home, ['take', 'port', '--run', '2'], { env }), 0);

  const j = json(await cli(home, ['env', '--run', '1'], { env }));
  assert.deepEqual(j.owner, { type: 'run', id: '1' });
  assert.deepEqual(j.devices, [
    { id: 'my-phone', platform: 'android', type: 'physical', serial: 'R5CT12' },
    { id: 'phone', platform: 'ios', type: 'physical', udid: '00008030-001A2B3C4D5E802E' },
  ]);
  assert.deepEqual(j.ports, [{ port: 19000, derived_from: null }, { port: 23000, derived_from: 19000 }]);

  const sh = await cli(home, ['env', '--run', '1', '--format', 'sh'], { env });
  expectExit(sh, 0);
  const seen = execFileSync('sh', ['-c', 'eval "$1"; echo "$DIBS_PORT $DIBS_PORT_PLUS_4000 $DIBS_PORTS $DIBS_DEVICE_MY_PHONE $DIBS_DEVICE_PHONE $DIBS_OWNER"', 'sh', sh.stdout], { encoding: 'utf8' });
  assert.equal(seen.trim(), '19000 23000 19000 23000 R5CT12 00008030-001A2B3C4D5E802E run:1');

  assert.deepEqual(json(await cli(home, ['env', '--run', '9'], { env })).devices, []);
  expectExit(await cli(home, ['env', '--run', '1', '--format', 'xml'], { env }), 1);
});

// Source: "POSIX lines, safe to eval" (src/env.ts), and the shipped skill tells agents to eval the output. The owner id, the
// device id and the serial are text a person chooses, so a quote and a command in any of them must reach the variables as plain text.
test('CLI: env --format sh evals to the exact owner id, device variable and serial when they hold a quote and a command', async () => {
  const dir = scratch('dibs quote ');
  const device = "odd'; touch pwned; echo '";
  const home = cliHome(INVENTORY_YAML + `  - {id: "${device}", platform: android, type: physical, serial: "R5'x"}\n`);
  const { env } = stubTools({});
  const run = "o'; touch pwned; echo '";
  expectExit(await cli(home, ['take', device, '--run', run], { env }), 0);
  const sh = await cli(home, ['env', '--run', run, '--format', 'sh'], { env });
  expectExit(sh, 0);
  // Run in the scratch folder, so a command the eval ran would leave `pwned` there.
  const seen = execFileSync('sh', ['-c', 'eval "$1"; printf "%s|%s" "$DIBS_OWNER" "$DIBS_DEVICE_ODD___TOUCH_PWNED__ECHO__"', 'sh', sh.stdout], { encoding: 'utf8', cwd: dir });
  assert.equal(seen, `run:${run}|R5'x`);
  assert.equal(existsSync(join(dir, 'pwned')), false, 'a quote in an id ran the touch command');
});

// Source: "adopt <device> for a device booted without a lease".
test('CLI: adopt leases a device that runs without a lease, once, for its caller only', async () => {
  const home = cliHome();
  const { env } = stubTools({ iosBooted: ['5C1F0A7E-9B2D-4E61-8A34-2D7B90C1E4F5'] });
  expectExit(await cli(home, ['take', 'sim', '--run', '1'], { env }), 6);
  const a = await cli(home, ['adopt', 'sim', '--run', '1'], { env });
  expectExit(a, 0);
  assert.deepEqual([json(a).leases[0].owner_id, json(a).leases[0].note], ['1', 'adopted']);
  expectExit(await cli(home, ['adopt', 'sim', '--run', '1'], { env }), 0);
  expectExit(await cli(home, ['adopt', 'sim', '--run', '2'], { env }), 2);
  expectExit(await cli(home, ['take', 'sim', '--run', '1'], { env }), 0);
  expectExit(await cli(home, ['adopt', 'phone', '--run', '1'], { env }), 12);
  expectExit(await cli(home, ['adopt', 'ghost', '--run', '1'], { env }), 3);
});

test('CLI: doctor names a device booted without a lease and, when a probe fails, says so instead of staying silent', async () => {
  const home = cliHome();
  const booted = await cli(home, ['doctor'], { env: stubTools({ iosBooted: ['5C1F0A7E-9B2D-4E61-8A34-2D7B90C1E4F5'] }).env });
  expectExit(booted, 10);
  assert.deepEqual(json(booted).findings.map((f: { kind: string; resource: string }) => [f.kind, f.resource]), [['booted-without-lease', 'sim']]);
  const noTools = await cli(home, ['doctor'], { env: { PATH: stubTools({ adb: false, xcrun: false }).bin } });
  expectExit(noTools, 10);
  assert.ok(json(noTools).findings.some((f: { kind: string }) => f.kind === 'probe-failed'));
});
