import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { INVENTORY_YAML, cli, cliHome, cliPath, errorJson, expectExit, json, scratch, stubTools, type Run } from './helpers.ts';

const { env } = stubTools({});

// A caller parses stderr as one JSON object, and reads exit 3 as "no such device".
const usageError = (r: Run, message: RegExp) => {
  expectExit(r, 1);
  assert.equal(r.stdout, '');
  const { error, message: said } = JSON.parse(r.stderr);
  assert.equal(error, 'error');
  assert.match(said, message);
};

// A flag that a command ignores must not pass for one that works, and a user learns the flags of a command from its usage line. Each
// command gets every flag there is: it has to refuse all but those of its line.
test('CLI: the usage line of a command lists the flags it takes, and the command refuses every other flag by name', async () => {
  const owner = ['--run', '--checkout', '--human'];
  const usage = (await cli(scratch(), ['--help'])).stdout;
  const lines = usage.split('\n').filter((l) => /^  dibs [a-z]/.test(l)).map((l) => l.trim().split(/ {2,}/)[0]!);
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

// `take --timeout 30` looks like a wait and is none, one of two --run ids would be dropped, an empty or hexadecimal --wait would
// count as a number the caller did not write, and a negative time is over before it starts.
test('CLI: a call with a flag that would not do what it says leases nothing', async () => {
  const home = cliHome(`${INVENTORY_YAML}pools: {build: 1}\n`);
  const port = (...flags: string[]) => cli(home, ['take', 'port', '--run', 'a', ...flags], { env });
  const [foreign, twice, empty, hex, negative, runWait, runTimeout] = await Promise.all([
    port('--timeout', '30'), port('--run', 'b'), port('--wait', ''), port('--wait', '0x10'), port('--wait=-1'),
    cli(home, ['run', '--take', 'port', '--wait', 'abc', '--', 'true'], { env }),
    cli(home, ['run', '--pool', 'build', '--timeout=-1', '--', 'true'], { env }),
  ]);
  usageError(foreign, /--timeout/);
  usageError(twice, /--run/);
  usageError(empty, /--wait/);
  usageError(hex, /--wait/);
  usageError(negative, /^--wait must be seconds >= 0/);
  usageError(runWait, /^--wait must be seconds/);
  usageError(runTimeout, /^--timeout must be seconds >= 0/);
  assert.deepEqual(json(await cli(home, ['list'], { env })).leases, []);
});

// A word that a command ignores must not pass for one that works: a caller of `dibs disk /tmp` would read the numbers of the home folder as
// those of /tmp. A refused call changes nothing, so it does not even create the registry.
test('CLI: a command that takes no words refuses one by name and opens no registry', async () => {
  const home = cliHome();
  const calls = [['disk', '/tmp'], ['list', 'phone'], ['devices', 'ios'], ['reap', 'sim'], ['prune', 'phone'], ['doctor', '--fix', 'true'], ['env', 'a']];
  await Promise.all(calls.map(async (args) => usageError(await cli(home, args, { env }), new RegExp(`^${args[0]} does not use "${args.at(-1)}"$`))));
  assert.equal(existsSync(join(home, 'leases.db')), false);
});

// The wait, the note and the boot of a run are for the devices of --take, and its timeout is for the slot of --pool. A caller of
// `run --pool build --wait 30` would otherwise wait for its slot up to the default 1800 s.
test('CLI: run refuses a flag that needs a missing --take or --pool, and does not start the command', async () => {
  const home = cliHome(`${INVENTORY_YAML}pools: {build: 1}\n`);
  const ran = join(home, 'ran');
  const run = (...flags: string[]) => cli(home, ['run', '--run', 'a', ...flags, '--', 'touch', ran], { env });
  usageError(await run('--take', 'port', '--timeout', '30'), /--timeout needs --pool$/);
  for (const flag of [['--wait', '30'], ['--note', 'nightly'], ['--boot'], ['--keep-booted']]) {
    usageError(await run('--pool', 'build', ...flag), new RegExp(`${flag[0]} needs --take$`));
  }
  assert.equal(existsSync(ran), false);
  expectExit(await run('--take', 'port', '--pool', 'build', '--timeout', '30', '--wait', '30', '--note', 'nightly', '--keep-booted'), 0);
  assert.equal(existsSync(ran), true);
});

// The README promises one JSON line on stderr for a failure, and a mistyped command must leave nothing behind. `constructor` is a name
// every JavaScript object has.
test('CLI: an unknown command answers with one JSON error line and creates no registry', async () => {
  const home = join(scratch(), 'home');
  for (const cmd of ['frobnicate', 'constructor']) usageError(await cli(home, [cmd]), new RegExp(`"${cmd}"`));
  assert.equal(existsSync(home), false);
});

// Exit 3 says that a device is not known, so a call that names none, or a known one twice, must not answer with it.
test('CLI: a take of nothing or of one device twice, and a forced give of nothing, are usage errors, not an unknown device', async () => {
  const home = cliHome();
  usageError(await cli(home, ['take', '--run', 'a'], { env }), /nothing to take/);
  usageError(await cli(home, ['take', 'phone', '00008030-001A2B3C4D5E802E', '--run', 'a'], { env }), /listed twice/);
  usageError(await cli(home, ['give', '--force'], { env }), /name the resources/);
});

// The usage line of `run` offers --wait and --note for the devices of --take, as that of `take` does.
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
