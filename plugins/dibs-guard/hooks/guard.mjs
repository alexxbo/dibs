#!/usr/bin/env node
// PreToolUse hook for Bash. Denies a command that boots, creates or clones a simulator or starts an emulator when
// dibs does not hold that device for the working folder. It reads only. A missing dibs or unreadable input lets the
// command run; any other failure of `dibs env` leaves nothing held, so a boot or an emulator start is denied.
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

// Each device command in the line with the device it names: a udid or AVD name, '' for none, null for a command
// that never names one (create, clone).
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
      if (verb === 'create' || verb === 'clone') found.push({ what: `simctl ${verb}`, target: null });
      if (verb === 'boot') found.push({ what: 'simctl boot', target: t[t.indexOf('boot', sim) + 1] ?? '' });
    }
    if (basename(t[0] ?? '') === 'emulator') {
      const rest = t.slice(1);
      const i = rest.findIndex((a) => a === '-avd' || /^@\S/.test(a));
      if (i >= 0) found.push({ what: 'emulator -avd', target: rest[i].startsWith('@') ? rest[i].slice(1) : (rest[i + 1] ?? '') });
    }
  }
  return found;
}

const found = offences(command);
if (found.length === 0) process.exit(0);

let held = null;
try {
  const env = JSON.parse(
    execFileSync('dibs', ['env'], { cwd: input.cwd || process.cwd(), encoding: 'utf8', timeout: 15_000, stdio: ['ignore', 'pipe', 'ignore'] }),
  );
  held = new Set(env.devices.flatMap((d) => [d.udid, d.avd, d.serial].filter(Boolean)));
} catch (e) {
  // No dibs on this machine: nothing to enforce. Any other failure leaves an empty set, so the device is not held.
  if (e.code === 'ENOENT') process.exit(0);
  held = new Set();
}

const bad = found.filter((f) => f.target === null || !(held.has(f.target) || /^\$\{?DIBS_/.test(f.target)));
if (bad.length === 0) process.exit(0);

const reason =
  `dibs holds the simulators and emulators of this Mac, so do not run ${bad.map((b) => b.what).join(', ')} on a device you do not hold. ` +
  'Run `dibs take ios:iphone` (or android:phone, or a device id) and then `dibs env` for the udid, serial and ports; use only those. ' +
  'Never create a device. Outside a git worktree pass the same literal --run <id> to take, env and give, and boot what you hold by its variable: ' +
  'eval "$(dibs env --run <id> --format sh)" && xcrun simctl boot "$DIBS_DEVICE_<ID>". Give back with `dibs give`.';
process.stdout.write(
  JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: reason } }) + '\n',
);
