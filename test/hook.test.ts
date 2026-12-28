import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { chmodSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { cliPath, INVENTORY_YAML, scratch, stubTools } from './helpers.ts';

const guard = fileURLToPath(new URL('../plugins/dibs-guard/hooks/guard.mjs', import.meta.url));

// A real dibs (the sources) over stand-in xcrun, adb and lsof, with one registry; `git init` makes a worktree owner.
function world() {
  const tools = stubTools({});
  const home = scratch();
  writeFileSync(join(home, 'inventory.yaml'), INVENTORY_YAML);
  writeFileSync(
    join(tools.bin, 'dibs'),
    `#!/bin/sh\nexport DIBS_HOME="${home}" MACHINE_HOME="${home}"\nexec "${process.execPath}" --disable-warning=ExperimentalWarning "${cliPath}" "$@"\n`,
  );
  chmodSync(join(tools.bin, 'dibs'), 0o755);
  const tree = scratch('dibs worktree ');
  execFileSync('git', ['init', '-q'], { cwd: tree });
  return { tools, tree, dibs: (...a: string[]) => execFileSync(join(tools.bin, 'dibs'), a, { cwd: tree, env: tools.env, encoding: 'utf8' }) };
}

function hook(env: Record<string, string>, cwd: string, command: string, tool = 'Bash'): Promise<{ code: number | null; out: string }> {
  return new Promise((resolve) => {
    const p = spawn(process.execPath, [guard], { env, stdio: ['pipe', 'pipe', 'ignore'] });
    let out = '';
    p.stdout.on('data', (d) => (out += d));
    p.on('close', (code) => resolve({ code, out }));
    p.stdin.end(JSON.stringify({ tool_name: tool, cwd, tool_input: { command } }));
  });
}
const denied = (r: { out: string }) => (r.out ? JSON.parse(r.out).hookSpecificOutput.permissionDecision : 'allow');

// Source: the task goal, "a PreToolUse hook that denies a bare xcrun simctl boot, simctl create and emulator -avd and
// names the take command".
test('the hook denies a bare simctl boot, simctl create and emulator -avd and names dibs take', async () => {
  const w = world();
  for (const c of ['xcrun simctl boot ABC-123', 'xcrun simctl create x iPhone-16 iOS27', 'emulator -avd Pixel_8', 'nohup emulator -avd Pixel_8 &', 'nohup xcrun simctl boot ABC-123', '~/Library/Android/sdk/emulator/emulator @Pixel_8 -no-window', 'cd app && xcrun simctl boot ABC-123 && open -a Simulator']) {
    const r = await hook(w.tools.env, w.tree, c);
    assert.equal(r.code, 0, c);
    assert.equal(denied(r), 'deny', c);
    assert.match(JSON.parse(r.out).hookSpecificOutput.permissionDecisionReason, /dibs take/, c);
  }
});

test('the hook lets other commands pass, including reads of simctl and emulator and other tools', async () => {
  const w = world();
  for (const c of ['xcrun simctl list -j', 'xcrun simctl bootstatus ABC-123', 'emulator -list-avds', 'git commit -m "simctl boot is denied"; ls', 'timeout 60 xcrun simctl bootstatus ABC-123', 'xcrun simctl help bootstatus', 'bash -c "xcrun simctl list"', 'bash scripts/boot.sh', 'echo a | xargs -n 1 grep emulator', 'adb -s emulator-5554 emu avd name', 'adb shell input keyevent 4 2>&1'])
    assert.equal(denied(await hook(w.tools.env, w.tree, c)), 'allow', c);
  assert.equal(denied(await hook(w.tools.env, w.tree, 'xcrun simctl boot ABC-123', 'Read')), 'allow', 'only Bash is judged');
});

// Source: the task goal: a boot by hand is refused in compound shell forms too, not only as the first word of the line.
test('the hook denies a boot behind a shell keyword, a wrapper, a single &, a shell -c string or bootstatus -b', async () => {
  const w = world();
  for (const c of [
    'for u in A B; do xcrun simctl boot "$u"; done',
    'if true; then xcrun simctl boot ABC-123; fi',
    'if false; then :; else xcrun simctl boot ABC-123; fi',
    'xcrun simctl list | grep -q Booted || { xcrun simctl boot ABC-123; }',
    '! xcrun simctl boot ABC-123',
    'while ! xcrun simctl boot ABC-123; do sleep 1; done',
    'sleep 1 & xcrun simctl boot ABC-123',
    'timeout 120 xcrun simctl boot ABC-123',
    'timeout -k 5 -s KILL 2m xcrun simctl boot ABC-123',
    'echo ABC-123 | xargs xcrun simctl boot',
    'echo ABC-123 | xargs -n 1 -I {} xcrun simctl boot {}',
    'env -u FOO xcrun simctl boot ABC-123',
    'arch -arm64 xcrun simctl boot ABC-123',
    'nice -n 10 caffeinate -i emulator -avd Pixel_8',
    "bash -c 'xcrun simctl boot ABC-123'",
    '/bin/zsh -lc "timeout 60 xcrun simctl boot ABC-123"',
    'sh -c "emulator -avd Pixel_8"',
    'eval "xcrun simctl boot ABC-123"',
    'xcrun simctl bootstatus ABC-123 -b',
    'xcrun simctl bootstatus -b ABC-123',
    'timeout 120 \\\n  xcrun simctl boot ABC-123',
    'emulator @$(emulator -list-avds | head -1)',
    "bash -ce 'xcrun simctl boot ABC-123'",
    'xcrun simctl bootstatus "$(cat udid)" -b',
  ])
    assert.equal(denied(await hook(w.tools.env, w.tree, c)), 'deny', c);
});

// Source: the skill forbids shutting down, erasing and deleting a device by hand: each can end another holder's device.
test('the hook denies shutting down, erasing and deleting a device by hand', async () => {
  const w = world();
  for (const c of ['xcrun simctl shutdown all', 'xcrun simctl shutdown ABC-123', 'xcrun simctl erase all', 'xcrun simctl delete ABC-123', 'adb -s emulator-5554 emu kill', 'adb -s "$(cat serial)" emu kill'])
    assert.equal(denied(await hook(w.tools.env, w.tree, c)), 'deny', c);
  // The refused `delete unavailable` has a dibs way, which the message names.
  const r = await hook(w.tools.env, w.tree, 'xcrun simctl delete unavailable');
  assert.match(JSON.parse(r.out).hookSpecificOutput.permissionDecisionReason, /dibs doctor --delete-unavailable/);
});

// Source: the lifecycle goal, "take --boot boots what it leases": dibs boots and counts the device, so the agent never
// boots it, not even one its worktree holds.
test('the hook denies booting a held device by hand and points at take --boot', async () => {
  const w = world();
  w.dibs('take', 'sim');
  for (const c of ['xcrun simctl boot 5C1F0A7E-9B2D-4E61-8A34-2D7B90C1E4F5', 'xcrun simctl boot "$DIBS_DEVICE_SIM"', 'xcrun simctl boot "${DIBS_DEVICE_SIM}"', 'emulator -avd Pixel_8']) {
    const r = await hook(w.tools.env, w.tree, c);
    assert.equal(denied(r), 'deny', c);
    assert.match(JSON.parse(r.out).hookSpecificOutput.permissionDecisionReason, /dibs take ios:iphone --boot/, c);
  }
});

// Source: the task goal's fallback contract: without the tool, the plain commands keep working.
test('the hook allows everything on a Mac where dibs was never set up, and on input it cannot read', async () => {
  const w = world();
  const bare = { PATH: '/usr/bin:/bin', HOME: scratch('dibs fake home ') };
  assert.equal(denied(await hook(bare, w.tree, 'xcrun simctl boot ABC-123')), 'allow');
  const p = spawn(process.execPath, [guard], { env: w.tools.env, stdio: ['pipe', 'pipe', 'ignore'] });
  let out = '';
  p.stdout.on('data', (d) => (out += d));
  p.stdin.end('not json');
  assert.equal(await new Promise((r) => p.on('close', r)), 0);
  assert.equal(out, '', 'a deny would print JSON');
});

// Source: the task goal, "refuses a hand boot, erase or shutdown of a simulator or emulator also while Homebrew upgrades dibs, and stays silent
// on a Mac where dibs was never set up": an upgrade removes the command, not the registry.
for (const variables of [[], ['DIBS_HOME'], ['MACHINE_HOME'], ['DIBS_HOME', 'MACHINE_HOME']])
  test(`without the dibs command the hook refuses only while dibs has a registry in ${variables.join(' before ') || 'the default home'}`, async () => {
    const homes = Object.fromEntries(variables.map((v) => [v, scratch()]));
    const env = { ...stubTools({}).env, HOME: scratch('dibs fake home '), ...homes };
    const registry = join(homes.DIBS_HOME ?? homes.MACHINE_HOME ?? join(env.HOME, '.machine'), 'leases.db');
    const tree = scratch('dibs worktree ');
    const boot = 'xcrun simctl boot ABC-123';
    assert.equal(denied(await hook(env, tree, boot)), 'allow', 'dibs was never set up');
    execFileSync(process.execPath, ['--disable-warning=ExperimentalWarning', cliPath, 'list'], { env, stdio: 'ignore' }); // makes the registry
    for (const c of [boot, 'xcrun simctl shutdown all', 'xcrun simctl erase ABC-123', 'emulator -avd Pixel_8', 'adb -s emulator-5554 emu kill'])
      assert.equal(denied(await hook(env, tree, c)), 'deny', c);
    assert.equal(denied(await hook(env, tree, 'xcrun simctl list -j')), 'allow', 'a read');
    // Source: the task's cost to weigh: the registry stays after dibs is uninstalled, so the message must say how to end the refusals.
    const reason = JSON.parse((await hook(env, tree, boot)).out).hookSpecificOutput.permissionDecisionReason;
    assert.ok(reason.includes(`deleting ${registry} ends these refusals`), reason);
    assert.match(reason, /brew install alexxbo\/tap\/dibs/);
    rmSync(registry);
    assert.equal(denied(await hook(env, tree, boot)), 'allow', 'after the way out');
  });

// Source: the skill: of all errors on the registry, only "No such file or directory" means that dibs was never set up.
test('without the dibs command the hook refuses when it cannot look at the registry', async () => {
  const home = scratch();
  chmodSync(home, 0o000);
  const r = await hook({ PATH: '/usr/bin:/bin', HOME: scratch('dibs fake home '), DIBS_HOME: home }, scratch(), 'xcrun simctl boot ABC-123');
  chmodSync(home, 0o755);
  assert.equal(denied(r), 'deny');
});

test('the plugin manifests name the hook the hook file runs', () => {
  const root = fileURLToPath(new URL('..', import.meta.url));
  const market = JSON.parse(readFileSync(join(root, '.claude-plugin', 'marketplace.json'), 'utf8'));
  const plugin = market.plugins[0];
  const hooks = JSON.parse(readFileSync(join(root, plugin.source, 'hooks', 'hooks.json'), 'utf8'));
  assert.match(hooks.hooks.PreToolUse[0].hooks[0].command, /hooks\/guard\.mjs/);
  assert.equal(JSON.parse(readFileSync(join(root, plugin.source, '.claude-plugin', 'plugin.json'), 'utf8')).name, plugin.name);
});
