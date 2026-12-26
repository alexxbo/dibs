import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EXIT } from '../src/errors.ts';
import { cli, cliHome, errorJson, expectExit, json, stubTools } from './helpers.ts';

// Source: "Give each exit cause its own code (today exit 3 covers three causes)".
test('every failure cause has its own exit code, and 2 to 5 keep their old meaning', () => {
  const codes = Object.values(EXIT);
  assert.equal(new Set(codes).size, codes.length);
  assert.deepEqual([EXIT.busy, EXIT['unknown-resource'], EXIT['not-owner'], EXIT['pool-timeout']], [2, 3, 4, 5]);
  assert.ok(codes.every((c) => c >= 2));
});

// Source: the exit table of README.md ("Exit codes"). Scripts branch on these numbers, so the whole table is pinned, not only
// the names of the errors.
test('each failure cause keeps the exit code the README documents, registry-locked (11) included', () => {
  assert.deepEqual(EXIT, {
    busy: 2,
    'unknown-resource': 3,
    'not-owner': 4,
    'pool-timeout': 5,
    'booted-without-lease': 6,
    'no-free-port': 7,
    'probe-failed': 8,
    'unknown-lease': 9,
    'doctor-findings': 10,
    'registry-locked': 11,
    'not-booted': 12,
    'boot-failed': 13,
    capacity: 14,
    'save-failed': 15,
  });
});

test('CLI: each cause exits with its code and an error JSON on stderr', async () => {
  const one = `ports: {from: 19000, to: 19000}\ndisk: {dispatch_min_gb: 40, run_min_gb: 15}\ndevices:\n  - {id: phone, platform: ios, type: physical, udid: 00008030-000000000000000A}\n  - {id: sim, platform: ios, type: sim, udid: 5C1F0A7E-9B2D-4E61-8A34-2D7B90C1E4F5}\n  - {id: emu, platform: android, type: sim, avd: avd_one}\n`;
  const home = cliHome(one);
  const { env } = stubTools({ iosBooted: ['5C1F0A7E-9B2D-4E61-8A34-2D7B90C1E4F5'] });
  const run = (args: string[]) => cli(home, args, { env });

  expectExit(await run(['take', 'phone', '--run', '1']), 0);
  const busy = await run(['take', 'phone', '--run', '2']);
  expectExit(busy, 2);
  assert.equal(errorJson(busy).error, 'busy');
  assert.deepEqual(errorJson(busy).detail.map((l: { resource: string; owner_type: string; owner_id: string }) => [l.resource, l.owner_type, l.owner_id]), [['phone', 'run', '1']], 'the holder is in the JSON');

  const unknown = await run(['take', 'nope', '--run', '1']);
  expectExit(unknown, 3);
  assert.equal(errorJson(unknown).error, 'unknown-resource');

  expectExit(await run(['give', 'phone', '--run', '2']), 4);

  const booted = await run(['take', 'sim', '--run', '1']);
  expectExit(booted, 6);
  assert.equal(errorJson(booted).error, 'booted-without-lease');

  expectExit(await run(['take', 'port', '--run', '1']), 0);
  const noPort = await run(['take', 'port', 'port', '--run', '1']);
  expectExit(noPort, 7);
  assert.equal(errorJson(noPort).error, 'no-free-port');

  const unknownLease = await run(['give', 'emu', '--run', '1']);
  expectExit(unknownLease, 9);
  assert.equal(errorJson(unknownLease).error, 'unknown-lease');
  assert.equal(json(await run(['list'])).leases.length, 2, 'nothing was released or added by the failures');

  const notBooted = await run(['adopt', 'emu', '--run', '1']);
  expectExit(notBooted, 12);
  assert.equal(errorJson(notBooted).error, 'not-booted');
});
