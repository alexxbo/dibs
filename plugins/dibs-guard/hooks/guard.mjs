#!/usr/bin/env node
// PreToolUse hook for Bash. Denies a command that boots, creates or clones a simulator or starts an emulator, and
// names `dibs take --boot` instead. It reads only. A missing dibs or unreadable input lets the command run.
import { execFileSync } from 'node:child_process';
import { basename } from 'node:path';

const chunks = [];
for await (const c of process.stdin) chunks.push(c);
let input;
try {
  input = JSON.parse(Buffer.concat(chunks).toString('utf8'));
} catch {
  process.exit(0);
}
const command = input?.tool_input?.command;
if (input?.tool_name !== 'Bash' || typeof command !== 'string') process.exit(0);

const unquote = (t) => t.replace(/^['"]|['"]$/g, '');

// Each device command in the line.
function offences(line) {
  const found = [];
  for (const segment of line.split(/&&|\|\||;|\||\n|\(|\)|`|\$\(/)) {
    const words = segment.trim().split(/\s+/).map(unquote);
    // The program is the first word that is not VAR=value or a wrapper; a commit message that says "simctl boot" is not one.
    const start = words.findIndex((w) => !/^\w+=/.test(w) && !['sudo', 'env', 'command', 'exec', 'time', 'nohup'].includes(w));
    const t = start < 0 ? [] : words.slice(start);
    const sim = ['xcrun', 'simctl'].includes(basename(t[0] ?? '')) ? t.indexOf('simctl') : -1;
    if (sim >= 0) {
      const verb = t.slice(sim + 1).find((a) => !a.startsWith('-'));
      if (verb === 'create' || verb === 'clone') found.push({ what: `simctl ${verb}` });
      if (verb === 'boot') found.push({ what: 'simctl boot' });
    }
    if (basename(t[0] ?? '') === 'emulator') {
      const rest = t.slice(1);
      const i = rest.findIndex((a) => a === '-avd' || /^@\S/.test(a));
      if (i >= 0) found.push({ what: 'emulator -avd' });
    }
  }
  return found;
}

const found = offences(command);
if (found.length === 0) process.exit(0);

// Without dibs on this machine there is nothing to enforce. `--help` reads nothing and needs no registry.
try {
  execFileSync('dibs', ['--help'], { cwd: input.cwd || process.cwd(), timeout: 15_000, stdio: 'ignore' });
} catch (e) {
  if (e.code === 'ENOENT') process.exit(0);
}

// Booting is dibs's job (`take --boot`), which also records the boot, counts it against the cap and shuts it down again;
// a boot by hand is denied even for a device the worktree holds.
const reason =
  `dibs boots and shuts down the simulators and emulators of this Mac, so do not run ${found.map((b) => b.what).join(', ')} yourself. ` +
  'Run `dibs take ios:iphone --boot` (or android:phone --boot, add --headless for an emulator without a window, or a device id) ' +
  'and then `dibs env` for the udid, serial and ports; use only those. If you already hold the device and it is shut down, run the same take again. ' +
  'Never create a device. If another agent may share your git worktree, or outside one, pass your own literal --run <id> to take, env and give. ' +
  'Give back with `dibs give`, with the same --run <id> if you took with one.';
process.stdout.write(
  JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: reason } }) + '\n',
);
