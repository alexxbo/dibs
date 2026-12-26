import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { cli, cliHome, cliPath, errorJson, expectExit, json, scratch, stubTools, type Run } from './helpers.ts';

const { env } = stubTools({});

// A caller parses stderr as one JSON object, and reads exit 3 as "no such device".
const usageError = (r: Run, message: RegExp) => {
  expectExit(r, 1);
  assert.equal(r.stdout, '');
  const { error, message: said } = JSON.parse(r.stderr);
  assert.equal(error, 'error');
  assert.match(said, message);
};

// Source: audit findings cli-20 ("Flags that mean nothing to a command are accepted in silence") and docs-12 ("The usage line of
// `dibs run` leaves out --wait and --note"). Each command gets every flag there is: it has to refuse all but those of its usage line.
test('CLI: the usage line of a command lists the flags it takes, and the command refuses every other flag by name', async () => {
  const owner = ['--run', '--checkout', '--human'];
  const usage = (await cli(scratch(), ['--help'])).stdout;
  const lines = usage.split('\n').filter((l) => l.startsWith('  dibs ')).map((l) => l.trim().split(/ {2,}/)[0]!);
  const listed = new Map(lines.map((l) => [l.split(' ')[1]!, [...(l.match(/--[a-z-]+/g) ?? []), ...(l.includes('[owner]') ? owner : [])]]));
  const valued = new Set(['--run', '--checkout', ...lines.flatMap((l) => [...l.matchAll(/(--[a-z-]+) [^[\]]/g)].map((m) => m[1]!))]);
  const all = [...new Set([...listed.values()].flat())].sort();
  assert.ok(listed.size > 10 && all.length > 15, `read ${listed.size} commands and ${all.length} flags from the usage text`);

  const home = cliHome();
  const every = all.flatMap((f) => (valued.has(f) ? [f, 'x'] : [f]));
  const refused = await Promise.all([...listed.keys()].map(async (cmd) => {
    const r = await cli(home, [cmd, ...every], { env });
    usageError(r, new RegExp(`^${cmd} does not use --`));
    return [cmd, errorJson(r).message.match(/--[a-z-]+/g).sort()];
  }));
  assert.deepEqual(Object.fromEntries(refused), Object.fromEntries([...listed].map(([cmd, own]) => [cmd, all.filter((f) => !own.includes(f))])));
});

// Source: audit finding cli-20: "take --timeout 30 looks like a wait and is none", "take port --run a --run b leases for b",
// "An empty --wait counts as 0", "--wait 0x10 is accepted as 16".
test('CLI: a call with a flag that would not do what it says leases nothing', async () => {
  const home = cliHome();
  const port = (...flags: string[]) => cli(home, ['take', 'port', '--run', 'a', ...flags], { env });
  const [foreign, twice, empty, hex, unusedWait] = await Promise.all([
    port('--timeout', '30'), port('--run', 'b'), port('--wait', ''), port('--wait', '0x10'),
    cli(home, ['run', '--pool', 'none', '--wait', 'abc', '--', 'true'], { env }),
  ]);
  usageError(foreign, /--timeout/);
  usageError(twice, /--run/);
  usageError(empty, /--wait/);
  usageError(hex, /--wait/);
  usageError(unusedWait, /--wait/);
  assert.deepEqual(json(await cli(home, ['list'], { env })).leases, []);
});

// Source: audit findings cli-21 and docs-9: an unknown command "prints the whole USAGE text instead, after it has created the registry
// in the home folder". `constructor` is a name every JavaScript object has.
test('CLI: an unknown command answers with one JSON error line and creates no registry', async () => {
  const home = join(scratch(), 'home');
  for (const cmd of ['frobnicate', 'constructor']) usageError(await cli(home, [cmd]), new RegExp(`"${cmd}"`));
  assert.equal(existsSync(home), false);
});

// Source: audit finding cli-21: "take with nothing to take and give --force with no resource exit 3, the code documented for an unknown device".
test('CLI: a take of nothing and a forced give of nothing are usage errors, not an unknown device', async () => {
  const home = cliHome();
  usageError(await cli(home, ['take', '--run', 'a'], { env }), /nothing to take/);
  usageError(await cli(home, ['give', '--force'], { env }), /name the resources/);
});

// Source: audit finding docs-12: "A user who wants `run` to wait for a device does not learn that it can". The usage line now says so.
test('CLI: run --take retries a busy device for --wait seconds and records --note', async () => {
  const home = cliHome();
  expectExit(await cli(home, ['take', 'phone', '--run', 'other'], { env }), 0);
  const start = Date.now();
  expectExit(await cli(home, ['run', '--take', 'phone', '--wait', '2', '--run', 'a', '--', 'true'], { env }), 2);
  assert.ok(Date.now() - start >= 2000, 'gave up before the time was up');
  expectExit(await cli(home, ['give', '--run', 'other'], { env }), 0);
  const list = await cli(home, ['run', '--take', 'phone', '--wait', '2', '--note', 'nightly', '--run', 'a', '--', process.execPath, cliPath, 'list'], { env });
  assert.equal(json(list).leases[0].note, 'nightly');
});
