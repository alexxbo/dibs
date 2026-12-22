import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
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
  for (const c of ['xcrun simctl list -j', 'xcrun simctl bootstatus ABC-123', 'emulator -list-avds', 'git commit -m "simctl boot is denied"; ls'])
    assert.equal(denied(await hook(w.tools.env, w.tree, c)), 'allow', c);
  assert.equal(denied(await hook(w.tools.env, w.tree, 'xcrun simctl boot ABC-123', 'Read')), 'allow', 'only Bash is judged');
});

// Source: the task goal, "the skill tells agents to ... use only the returned udid": booting the leased device stays possible.
test('the hook allows booting a device the worktree holds and denies another', async () => {
  const w = world();
  w.dibs('take', 'sim');
  assert.equal(denied(await hook(w.tools.env, w.tree, 'xcrun simctl boot SIM-UDID')), 'allow');
  assert.equal(denied(await hook(w.tools.env, w.tree, 'xcrun simctl boot OTHER-UDID')), 'deny');
  assert.equal(denied(await hook(w.tools.env, w.tree, 'xcrun simctl boot "$DIBS_DEVICE_SIM"')), 'allow');
  assert.equal(denied(await hook(w.tools.env, w.tree, 'xcrun simctl boot "${DIBS_DEVICE_SIM}"')), 'allow');
  assert.equal(denied(await hook(w.tools.env, w.tree, 'xcrun simctl create x t r')), 'deny', 'a device is never created');
});

// Source: the task goal's fallback contract: without the tool, the plain commands keep working.
test('the hook allows everything on a machine without dibs, and on input it cannot read', async () => {
  const w = world();
  const bare = { PATH: '/usr/bin:/bin' };
  assert.equal(denied(await hook(bare, w.tree, 'xcrun simctl boot ABC-123')), 'allow');
  const p = spawn(process.execPath, [guard], { env: w.tools.env, stdio: ['pipe', 'pipe', 'ignore'] });
  let out = '';
  p.stdout.on('data', (d) => (out += d));
  p.stdin.end('not json');
  assert.equal(await new Promise((r) => p.on('close', r)), 0);
  assert.equal(out, '', 'a deny would print JSON');
});

test('the plugin manifests name the hook the hook file runs', () => {
  const root = fileURLToPath(new URL('..', import.meta.url));
  const market = JSON.parse(readFileSync(join(root, '.claude-plugin', 'marketplace.json'), 'utf8'));
  const plugin = market.plugins[0];
  const hooks = JSON.parse(readFileSync(join(root, plugin.source, 'hooks', 'hooks.json'), 'utf8'));
  assert.match(hooks.hooks.PreToolUse[0].hooks[0].command, /hooks\/guard\.mjs/);
  assert.equal(JSON.parse(readFileSync(join(root, plugin.source, '.claude-plugin', 'plugin.json'), 'utf8')).name, plugin.name);
});
