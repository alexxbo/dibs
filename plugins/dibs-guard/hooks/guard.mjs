#!/usr/bin/env node
// PreToolUse hook for Bash. Denies a command that boots, creates, clones, shuts down, erases or deletes a simulator, or
// starts or kills an emulator, and names `dibs take --boot` instead. It reads only. A Mac where dibs was never set up or unreadable input lets
// the command run.
import { execFileSync } from 'node:child_process';
import { statSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, join, resolve } from 'node:path';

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

// Shell words that stand before the program.
const KEYWORDS = new Set(['if', 'then', 'else', 'elif', 'while', 'until', 'do', '{', '!']);
// Commands that run the command after their own options. Each names its options whose value is the next word, so that
// the value is not read as the program.
const WRAPPERS = {
  sudo: /^-[A-Za-z]*[ugCDhprtTU]$/,
  env: /^-[A-Za-z0]*[uCP]$/,
  xargs: /^-[A-Za-z0]*[adEIJLnPRSs]$/,
  timeout: /^(-[A-Za-z]*[ks]|--kill-after|--signal)$/,
  nice: /^-n$/,
  arch: /^-(arch|e|d)$/,
  caffeinate: /^-[a-z]*[tw]$/,
  exec: /^-a$/,
  time: /^-o$/,
  command: null,
  nohup: null,
  eval: null,
};

// The words from the program on. A commit message that says "simctl boot" has git there, not xcrun.
function program(words) {
  let i = 0;
  while (i < words.length) {
    const name = basename(words[i]);
    if (/^\w+=/.test(words[i]) || KEYWORDS.has(words[i])) i++;
    else if (Object.hasOwn(WRAPPERS, name)) {
      i++;
      while (words[i]?.startsWith('-')) i += WRAPPERS[name]?.test(words[i]) ? 2 : 1;
      if (name === 'timeout') i++; // its duration
    } else if (/^(ba|z|da|k)?sh$/.test(name)) {
      const c = words.findIndex((w, j) => j > i && /^-[a-z]*c[a-z]*$/.test(w));
      if (c < 0) break;
      i = c + 1; // the string after -c is a command line of its own
    } else break;
  }
  return words.slice(i);
}

// Each device command in the line.
function offences(line) {
  const found = new Set();
  // A second reading with each substitution as one `$`, so the cuts at its brackets do not split the words after it
  // from their program. The first reading judges the commands inside.
  const joined = line.replace(/\\\n/g, ' ');
  let outer = joined;
  for (let before; before !== outer; ) {
    before = outer;
    outer = outer.replace(/\$\([^()]*\)|`[^`]*`/g, () => '$');
  }
  // The cuts ignore quotes, so the commands inside a `-c` string are judged too. A single & cuts; 2>&1 only leaves a digit.
  for (const segment of `${joined}\n${outer}`.split(/[&|;\n()`]/)) {
    const t = program(segment.trim().split(/\s+/).map(unquote));
    const name = basename(t[0] ?? '');
    const sim = ['xcrun', 'simctl'].includes(name) ? t.indexOf('simctl') : -1;
    if (sim >= 0) {
      const args = t.slice(sim + 1);
      const verb = args.find((a) => !a.startsWith('-'));
      if (['boot', 'create', 'clone', 'shutdown', 'erase', 'delete'].includes(verb)) found.add(`simctl ${verb}`);
      // Without -b, bootstatus only waits.
      if (verb === 'bootstatus' && args.some((a) => /^-[cd]*b[bcd]*$/.test(a))) found.add('simctl bootstatus -b');
    }
    if (name === 'emulator' && t.slice(1).some((a) => a === '-avd' || /^@\S/.test(a))) found.add('emulator -avd');
    if (name === 'adb' && t.some((a, i) => a === 'emu' && t[i + 1] === 'kill')) found.add('adb emu kill');
  }
  return [...found];
}

const found = offences(command);
if (found.length === 0) process.exit(0);

const cwd = input.cwd || process.cwd();
let missing = '';
// `--help` reads nothing and needs no registry.
try {
  execFileSync('dibs', ['--help'], { cwd, timeout: 15_000, stdio: 'ignore' });
} catch (e) {
  if (e.code === 'ENOENT') missing = withoutCommand();
}

// Homebrew removes the command while it upgrades dibs and leaves the registry, so there is nothing to enforce only on a Mac
// that has neither. The registry also stays after an uninstall, so the message says how to end the refusals. The PATH of this
// hook can lack a dibs that the shell of the agent finds, so the message lets the agent look for itself.
function withoutCommand() {
  // The same lookup as in src/cli.ts.
  const registry = resolve(cwd, process.env.DIBS_HOME ?? process.env.MACHINE_HOME ?? join(homedir(), '.machine'), 'leases.db');
  try {
    statSync(registry);
  } catch (e) {
    // Any other error hides a registry that can be there.
    if (e.code === 'ENOENT') process.exit(0);
  }
  return (
    `This hook finds no \`dibs\` command now, but the registry of dibs is on this Mac (${registry}): an upgrade can be running, and the leases still hold. ` +
    'If your shell finds no `dibs` either, wait one minute and run your dibs command again, up to five times; until it works, use only the devices that dibs already gave you. ' +
    'If the fifth try finds none, stop and tell the developer: `brew install alexxbo/tap/dibs` brings the command back, and if they removed dibs on purpose, ' +
    `deleting ${registry} ends these refusals. Leave both to the developer. `
  );
}

// Booting and shutting down are dibs's job, which records each boot, counts it against the cap and shuts it down again;
// by hand it is denied even for a device the worktree holds.
const reason =
  `dibs boots and shuts down the simulators and emulators of this Mac, so do not run ${found.join(', ')} yourself. ` +
  missing +
  'Run `dibs take ios:iphone --boot` (or android:phone --boot, add --headless for an emulator without a window, or a device id) ' +
  'and then `dibs env` for the udid, serial and ports; use only those. If you already hold the device and it is shut down, run the same take again. ' +
  'Never create, erase or delete a device. If another agent may share your git worktree, or outside one, pass your own literal --run <id> to take, env and give. ' +
  'Give back with `dibs give`, with the same --run <id> if you took with one; it shuts down what dibs booted. ' +
  'Leave a device you did not take alone; `dibs doctor --delete-unavailable` removes unavailable simulators.';
process.stdout.write(
  JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: reason } }) + '\n',
);
