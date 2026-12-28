import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { INVENTORY_YAML, cli, cliHome, cliPath, errorJson, expectExit, json, scratch, stubLifecycle, stubTools } from './helpers.ts';

const shipped = fileURLToPath(new URL('../skills/dibs/SKILL.md', import.meta.url));
const fixture = (name: string) => readFileSync(fileURLToPath(new URL(`./fixtures/${name}`, import.meta.url)), 'utf8');
const run = (home: string, fakeHome: string, args: string[]) => cli(home, ['skill', ...args], { env: { HOME: fakeHome } });
// The default memory budget is half of the machine's memory, too little on a small CI runner for the two devices a test boots.
const BUDGET = 'limits: {memory_budget_gb: 18}\n';
const agents = (h: string) => join(h, '.agents', 'skills', 'dibs');
const claude = (h: string) => join(h, '.claude', 'skills', 'dibs');

// Source: the task goal, "SKILL.md, agentskills.io format": name equals the folder, a description, nothing else needed.
test('the shipped SKILL.md has agentskills.io frontmatter whose name is its folder name', () => {
  const text = readFileSync(shipped, 'utf8');
  const front = /^---\n([\s\S]*?)\n---\n/.exec(text)?.[1] ?? '';
  const field = (k: string) => new RegExp(`^${k}: (.+)$`, 'm').exec(front)?.[1];
  assert.equal(field('name'), 'dibs');
  assert.match(field('description') ?? '', /simulator/);
  assert.ok((field('description') ?? '').length <= 1024, 'agentskills.io caps the description at 1024 characters');
});

// Source: the task goal, what the skill tells an agent (and the lifecycle goal, boot with take --boot): take, use only returned ids, never create, give back,
// --run outside git, and the install line when the command is missing.
test('the skill carries each rule the goal names', () => {
  const t = readFileSync(shipped, 'utf8');
  for (const needle of ['dibs take', 'dibs env', 'dibs give', '--run <id>', 'Never boot, create', 'take ios:iphone --boot', '`xcrun simctl boot`', 'command -v dibs', 'brew install alexxbo/tap/dibs'])
    assert.ok(t.includes(needle), `missing: ${needle}`);
});

// Source: the audit's shared-worktree finding and the approved wording: agents in one worktree are one owner, so each passes its
// own --run id to take, env and give, and reads the list that give prints, which is empty with exit 0 when the owner it resolves holds nothing.
test("the skill's shared-worktree commands keep two agents of one worktree apart", async () => {
  const text = readFileSync(shipped, 'utf8');
  const section = text.split('### Can another agent share your worktree?')[1]?.split('\n1. ')[0] ?? '';
  const commands = [...section.matchAll(/```sh\n([\s\S]*?)```/g)]
    .flatMap((block) => block[1]!.split('\n'))
    .map((line) => line.replace(/#.*/, '').trim())
    .filter(Boolean);
  assert.deepEqual(commands.map((c) => c.split(' ', 2).join(' ')), ['dibs take', 'dibs env', 'dibs give']);
  const [take, env, give] = commands as [string, string, string];

  const m = stubLifecycle({ simctl: JSON.parse(fixture('simctl-list.json')), capabilities: JSON.parse(fixture('capabilities.json')), xctrace: fixture('xctrace-devices.txt'), avds: [] });
  const [home, worktree] = [cliHome(BUDGET), scratch()];
  execFileSync('git', ['init', '-q', worktree]);
  const agent = async (command: string, id: string) => {
    const r = await cli(home, command.replace('agent-login-fix', id).split(/\s+/).slice(1), { env: m.env, cwd: worktree });
    expectExit(r, 0);
    return json(r);
  };
  const holds = async (id: string) => {
    const e = await agent(env, id);
    return [...e.devices.map((d: { udid: string }) => d.udid), ...e.ports.map((p: { port: number }) => p.port)];
  };
  await agent(take, 'agent-a');
  await agent(take, 'agent-b');
  const [a, b] = [await holds('agent-a'), await holds('agent-b')];
  assert.equal(a.length + b.length, 4, 'a device and a port each');
  assert.equal(new Set([...a, ...b]).size, 4, 'nothing is shared');
  assert.deepEqual((await agent(give, 'agent-never-took')).leases, []);
  assert.equal((await agent(give, 'agent-a')).leases.length, 2);
  assert.deepEqual(await holds('agent-b'), b);
});

// Source: the task goal, "an example of dibs run --take ios:iphone --boot -- <command>": the line as written must lease, run and give back.
test("the skill's dibs run example runs its command on a leased simulator and gives it back", async () => {
  const line = /^dibs run --take .*$/m.exec(readFileSync(shipped, 'utf8'))?.[0] ?? '';
  const m = stubLifecycle({ simctl: JSON.parse(fixture('simctl-list.json')), capabilities: JSON.parse(fixture('capabilities.json')), xctrace: fixture('xctrace-devices.txt'), avds: [] });
  writeFileSync(join(m.bin, 'npm'), '#!/bin/sh\necho "$*"\nenv | grep ^DIBS_DEVICE_\n');
  chmodSync(join(m.bin, 'npm'), 0o755);
  const home = cliHome(BUDGET);
  const r = await cli(home, line.split(/\s+/).slice(1), { env: m.env });
  expectExit(r, 0);
  // Of the fixture's iPhones on its newest iOS, the first that is shut down.
  const udid = '0F2816C9-13A9-4464-8CA0-C37A1E18013B';
  assert.match(r.stdout, /^run e2e$/m);
  assert.match(r.stdout, new RegExp(`^DIBS_DEVICE_\\w+=${udid}$`, 'm'));
  assert.ok(m.callLog().split('\n').includes(`xcrun simctl boot ${udid}`), 'the simulator is booted');
  assert.deepEqual(json(await cli(home, ['list'], { env: m.env })).leases, []);
});

// Source: the task goal, "uses a device without a lease only on a Mac where dibs was never set up": while Homebrew upgrades dibs only the registry
// shows that it is set up, so the skill must look for the file that dibs makes, wherever its home is.
test("the skill's check for a missing dibs finds the registry of dibs, and none where dibs never ran", () => {
  const section = readFileSync(shipped, 'utf8').split('## When `dibs` is missing')[1] ?? '';
  const check = /```sh\n([\s\S]*?)\n```/.exec(section)?.[1] ?? '';
  for (const variables of [[], ['DIBS_HOME'], ['MACHINE_HOME'], ['DIBS_HOME', 'MACHINE_HOME']]) {
    const env = { ...stubTools({}).env, HOME: scratch('dibs fake home '), ...Object.fromEntries(variables.map((v) => [v, scratch()])) };
    const look = () => spawnSync('/bin/sh', ['-c', check], { env, encoding: 'utf8' });
    const label = variables.join(' and ') || 'the default home';
    assert.match(look().stderr, /No such file or directory/, label);
    const list = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', cliPath, 'list'], { env, encoding: 'utf8' });
    assert.equal(list.status, 0, list.stderr);
    assert.equal(look().status, 0, label);
  }
});

// Source: the task goal, "skill install writes the folder to ~/.agents/skills/<name> and ~/.claude/skills/<name>".
test('skill install writes both folders and a second install changes nothing', async () => {
  const [home, h] = [scratch(), scratch('dibs fake home ')];
  const first = await run(home, h, ['install']);
  expectExit(first, 0);
  assert.deepEqual(json(first).skill.map((a: { action: string }) => a.action), ['install', 'install']);
  for (const d of [agents(h), claude(h)]) {
    assert.equal(readFileSync(join(d, 'SKILL.md'), 'utf8'), readFileSync(shipped, 'utf8'));
    // Source: the task goal, "SKILL.md keeps a link to expo.md": an agent reads the installed folder, so the link must resolve there.
    const links = [...readFileSync(join(d, 'SKILL.md'), 'utf8').matchAll(/\]\(([^)#:]+)\)/g)].map((l) => l[1]!);
    assert.ok(links.includes('expo.md'), 'SKILL.md links the recipe');
    for (const l of links) assert.ok(existsSync(join(d, l)), `the installed skill lacks ${l}`);
  }
  assert.deepEqual(json(await run(home, h, ['install'])).skill.map((a: { action: string }) => a.action), ['unchanged', 'unchanged']);
  assert.deepEqual(readdirSync(join(h, '.agents', 'skills')), ['dibs'], 'no temp folder is left');
});

// Source: the task goal, "with a backup": a folder of that name the developer edited must survive.
test('skill install moves a different folder to a backup before it writes', async () => {
  const [home, h] = [scratch(), scratch('dibs fake home ')];
  mkdirSync(agents(h), { recursive: true });
  writeFileSync(join(agents(h), 'SKILL.md'), 'my own notes\n');
  const r = json(await run(home, h, ['install']));
  const backup = r.skill[0].backup as string;
  assert.equal(r.skill[0].action, 'update');
  assert.equal(readFileSync(join(backup, 'SKILL.md'), 'utf8'), 'my own notes\n');
  assert.ok(backup.startsWith(join(home, 'skill-backups')), 'outside every skills folder, so no agent loads it');
  assert.equal(r.skill[1].backup, null);
});

// Source: the task goal, "--dry-run".
test('skill install --dry-run and remove --dry-run change nothing and say what they would do', async () => {
  const [home, h] = [scratch(), scratch('dibs fake home ')];
  const dry = json(await run(home, h, ['install', '--dry-run']));
  assert.equal(dry.dry_run, true);
  assert.deepEqual(dry.skill.map((a: { action: string }) => a.action), ['install', 'install']);
  assert.equal(existsSync(join(h, '.agents')) || existsSync(join(h, '.claude')), false);
  await run(home, h, ['install']);
  const dryRemove = json(await run(home, h, ['remove', '--dry-run']));
  assert.deepEqual(dryRemove.skill.map((a: { action: string }) => a.action), ['remove', 'remove']);
  assert.ok(existsSync(agents(h)) && existsSync(claude(h)));
});

// Source: the task goal, "and removes both".
test('skill remove deletes both folders, keeps an edited one in a backup, and an absent skill is not an error', async () => {
  const [home, h] = [scratch(), scratch('dibs fake home ')];
  await run(home, h, ['install']);
  writeFileSync(join(claude(h), 'SKILL.md'), 'edited\n');
  const r = json(await run(home, h, ['remove']));
  assert.deepEqual(r.skill.map((a: { action: string }) => a.action), ['remove', 'remove']);
  assert.equal(existsSync(agents(h)) || existsSync(claude(h)), false);
  assert.equal(readFileSync(join(r.skill[1].backup, 'SKILL.md'), 'utf8'), 'edited\n');
  assert.equal(r.skill[0].backup, null, 'an unedited copy is deleted without a backup');
  const again = await run(home, h, ['remove']);
  expectExit(again, 0);
  assert.deepEqual(json(again).skill.map((a: { action: string }) => a.action), ['absent', 'absent']);
});

test('skill without install or remove is a usage error', async () => {
  const r = await run(scratch(), scratch('dibs fake home '), ['bogus']);
  expectExit(r, 1);
  assert.match(errorJson(r).message, /install or remove/);
});

// Source: the task goal: a sandbox that cannot write -wal and -shm beside leases.db must be named.
test('a registry folder the process cannot write fails with the sandbox rule, not a bare SQLite message', async () => {
  const home = scratch();
  expectExit(await cli(home, ['take', 'port', '--run', 'x'], { env: stubTools({}).env }), 0);
  chmodSync(home, 0o555);
  try {
    const r = await cli(home, ['list']);
    expectExit(r, 1);
    assert.match(errorJson(r).message, /write access to the whole folder/);
  } finally {
    chmodSync(home, 0o755);
  }
});

// Source: the Claude Code sandbox run of this task: `ps` is denied there, so outside git the process owner cannot be
// read and the error must send the agent to --run, which the skill tells it to pass.
test('outside git, an unreadable process owner says to pass --run, and --run still works', async () => {
  const home = scratch();
  const bin = stubTools({}).bin; // lsof only: no ps, no git
  const r = await cli(home, ['take', 'port'], { env: { PATH: bin } });
  expectExit(r, 1);
  assert.match(errorJson(r).message, /Pass --run <id>/);
  expectExit(await cli(home, ['take', 'port', '--run', 'x'], { env: { PATH: bin } }), 0);
});

// Source: review of this task: a first run in a sandbox where the registry folder does not exist yet must name the rule.
test('a registry folder that cannot be created fails with the sandbox rule too', async () => {
  const parent = scratch();
  chmodSync(parent, 0o555);
  try {
    const r = await cli(join(parent, 'registry'), ['list']);
    expectExit(r, 1);
    assert.match(errorJson(r).message, /write access to the whole folder/);
  } finally {
    chmodSync(parent, 0o755);
  }
});

// Source: the task goal, "launching an Expo or React Native app and Metro on the device and port dibs leases (iOS,
// Android, Maestro)": each command of the recipe, run as written, must reach its tool with what `dibs env` leased.
test('the launch commands of the skill reach each tool with the leased device and port', async () => {
  const m = stubLifecycle({ simctl: { devices: {} }, capabilities: {}, xctrace: '', avds: ['avd_one'] });
  const stub = (name: string, body: string) => {
    writeFileSync(join(m.bin, name), `#!/bin/sh\n${body}\n`);
    chmodSync(join(m.bin, name), 0o755);
  };
  const home = cliHome(INVENTORY_YAML + BUDGET);
  const env = { ...m.env, DIBS_HOME: home, MACHINE_HOME: home, ANDROID_AVD_HOME: join(home, 'avd') };
  expectExit(await cli(home, ['take', 'sim', 'emu', 'port', 'port+4000', '--boot', '--headless', '--run', 'a'], { env }), 0);
  const recipe = readFileSync(join(dirname(shipped), 'expo.md'), 'utf8');
  const commands = [...recipe.matchAll(/```sh\n([\s\S]*?)```/g)]
    .flatMap((block) => block[1]!.split('\n'))
    .filter((line) => line && !line.startsWith('#'))
    .map((line) => line.replaceAll('<IOS>', 'SIM').replaceAll('<ANDROID>', 'EMU').replaceAll('<slug>', 'demo').replaceAll('<bundle-id>', 'com.example.demo').replaceAll('<package>', 'com.example.demo'));
  // The boot needed the stand-ins that keep state; from here each tool only records its call.
  for (const tool of ['npx', 'maestro', 'xcrun', 'adb']) stub(tool, `echo "${tool} $*" >> "${m.log}"`);
  stub('dibs', `exec "${process.execPath}" --disable-warning=ExperimentalWarning "${cliPath}" "$@"`);
  writeFileSync(m.log, '');
  const script = `set -eu\neval "$(dibs env --run a --format sh)"\n${commands.join('\n')}\n`;
  const r = spawnSync('/bin/sh', ['-c', script], { env: { ...process.env, ...env }, encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  const link = 'exp+demo://expo-development-client/?url=http%3A%2F%2F127.0.0.1%3A19000';
  assert.deepEqual(m.callLog().trim().split('\n'), [
    'npx expo run:ios --device 5C1F0A7E-9B2D-4E61-8A34-2D7B90C1E4F5 --port 19000',
    'npx expo run:android --device avd_one --port 19000',
    'npx react-native start --port 19000',
    'npx react-native run-ios --udid 5C1F0A7E-9B2D-4E61-8A34-2D7B90C1E4F5 --port 19000 --no-packager',
    'xcrun simctl launch --terminate-running-process 5C1F0A7E-9B2D-4E61-8A34-2D7B90C1E4F5 com.example.demo -RCT_jsLocation localhost:19000',
    'npx react-native run-android --deviceId emulator-5554 --port 19000 --no-packager',
    'maestro --udid 5C1F0A7E-9B2D-4E61-8A34-2D7B90C1E4F5 --driver-host-port 23000 test flow.yaml',
    'maestro --udid emulator-5554 --driver-host-port 23000 test flow.yaml',
    'adb -s emulator-5554 reverse tcp:19000 tcp:19000',
    `xcrun simctl openurl 5C1F0A7E-9B2D-4E61-8A34-2D7B90C1E4F5 ${link}`,
    `adb -s emulator-5554 shell am start -a android.intent.action.VIEW -d ${link}`,
    'xcrun simctl launch --terminate-running-process 5C1F0A7E-9B2D-4E61-8A34-2D7B90C1E4F5 com.example.demo -RCT_jsLocation localhost:19000',
    'adb -s emulator-5554 shell monkey -p com.example.demo 1',
  ]);
});

// Source: after an upgrade the agents keep reading the old skill, so doctor says so.
test('doctor reports an installed skill that differs from the shipped one, until it is installed again', async () => {
  const [home, h] = [scratch(), scratch('dibs fake home ')];
  const env = { ...stubTools({}).env, HOME: h };
  const doctor = () => cli(home, ['doctor'], { env });
  expectExit(await doctor(), 0); // nothing installed: nothing is old
  await run(home, h, ['install']);
  writeFileSync(join(claude(h), '.DS_Store'), 'finder');
  expectExit(await doctor(), 0);
  writeFileSync(join(claude(h), 'SKILL.md'), 'the skill of an older dibs\n');
  const r = await doctor();
  expectExit(r, 10);
  assert.deepEqual(json(r).findings.map((f: { kind: string; detail: unknown }) => [f.kind, f.detail]), [['stale-skill', { target: claude(h) }]]);
  await run(home, h, ['install']);
  expectExit(await doctor(), 0);
});
