# Agents: the hook, sandboxes and work without dibs

[← dibs README](../README.md)

## Claude Code hook (optional)

The skill asks; this hook refuses the ordinary ways to do by hand what `dibs` does. It is a Claude Code plugin in a
marketplace in this repository. Before a Bash command runs, it denies these, also for a device the working folder holds:

- `xcrun simctl boot`, `create`, `clone`, `shutdown`, `erase` and `delete` (also `delete unavailable`), and
  `bootstatus` with `-b`, which boots. `bootstatus` without `-b` only waits, and goes through.
- `emulator -avd <name>` and `emulator @<name>`.
- `adb emu kill`.

The message names `dibs take --boot`. It finds these commands after `&&`, `||`, `;`, `|` or `&`, on a new line, in
`( )` and `$(...)`, in loops, conditions and `{ }`, after `VAR=value`, `sudo`, `env`, `command`, `exec`, `eval`, `time`, `nohup`,
`nice`, `timeout`, `xargs`, `arch` and `caffeinate`, and in a `bash -c`, `sh -c` or `zsh -c` string.

It reads the text of the command and nothing else, so it is a guard against a slip, not a barrier:

- It does not see a command in a variable (`$EMU -avd`), inside a script, or behind a wrapper that is not in the list
  above.
- It does not stop tools that boot a device themselves, such as `open -a Simulator`, `expo start --ios`, `expo run:ios`,
  `xcodebuild test` or `flutter emulators --launch`.
- It does not stop `avdmanager create avd` or `delete avd`, `adb emu avd snapshot` or other changes to a running device.
- It cuts the line without reading quotes, so it can also refuse quoted text that has one of these commands after `;`,
  `|`, `&` or a bracket, or at the start of a line: a commit message, a heredoc, or a search pattern such as
  `grep "simctl boot\|simctl erase"`.

Everything goes through on a Mac where `dibs` was never set up: one with no `dibs` command and no registry (`leases.db`, see
[Without the tool](#without-the-tool)). Where only the command is missing, as during a `brew upgrade`, the hook still refuses, and its
message tells the agent to wait and try again. The hook reads `PATH`, `DIBS_HOME` and `MACHINE_HOME` as Claude Code was started with them.

The hook runs with `node` from your `PATH`. The Homebrew install of `dibs` does not put one there: add
`$(brew --prefix node@24)/bin` to your `PATH`, or install Node another way. Without it Claude Code reports a hook error and
runs the command.

```sh
claude plugin marketplace add alexxbo/dibs
claude plugin install dibs-guard@dibs
claude plugin marketplace update dibs     # these two get a new version; restart Claude Code after them
claude plugin update dibs-guard@dibs
claude plugin marketplace remove dibs     # removes the marketplace and the plugin
```

## Sandboxes

`leases.db` is SQLite in WAL mode, so it also needs `leases.db-wal` and `leases.db-shm` beside it. An agent sandbox that
allows writes to your project folder only cannot open the registry: the error says `unable to open database file`, and
`dibs` adds the sandbox rule to it. Give the sandbox write access to the registry folder (`~/.machine`, or
`$DIBS_HOME`):

- Claude Code: add the folder to `sandbox.filesystem.allowWrite` in `~/.claude/settings.json`.
- Codex: add it to `writable_roots` under `[sandbox_workspace_write]` in `~/.codex/config.toml`.

That sandbox can also block `ps`, as Claude Code's does. Then the process owner cannot be read outside a git worktree: pass
`--run <id>`, as the skill says. A sweep that cannot read the start time of a live process-owned lease keeps it. If that pid
was reused by another process, the stale lease stays until a take or list outside the sandbox drops it.

Checked on macOS 27.3 with the folder added:

- Claude Code 2.1.358: `list` works, and so does `give` of a port. A `take` of a simulator, an emulator or a port exits 8 and leases
  nothing. A `give` of a device that `dibs` booted gives the lease back, but leaves the device running and exits 8. The sandbox stops
  `simctl` and `adb` and hides the processes outside it, so `dibs` cannot shut a device down, or tell which devices run and which
  ports are in use. Let Claude Code run `dibs` outside the sandbox: add `"dibs *"` to `sandbox.excludedCommands` in the same file.
  This applies to a `dibs` call that is the whole command, not to one inside a longer command line, such as
  `cd app && dibs take port`. The command you give to `dibs run` then runs outside the Claude Code sandbox too.
- Codex 0.180.0 and Gemini CLI 0.74.1: `take port` works and sees the ports that processes outside the sandbox use. Other takes
  were not run there.

Do not give a sandbox write access to `~/Library/Application Support/dibs`: dibs runs the code it keeps there. A call in a
sandbox that allows only the registry folder therefore never switches to a [downloaded release](reference.md#updating); the
next call outside it does.

A sandbox without network access stops the daily [look for a newer dibs](reference.md#a-newer-dibs): the command answers as
usual. Agents see no line about a new version, because their stderr is not a terminal.

Where `dibs` cannot run `simctl` or `adb`, as inside the Claude Code sandbox, `dibs env` also exits 8 while you hold a
simulator or emulator that dibs discovered. `eval "$(dibs env --format sh)"` hides that: `eval` succeeds and sets no
variables.

## Without the tool

Nobody has to install `dibs` to work on a project that uses it. On a Mac where `dibs` was never set up, an agent or a
developer uses the device the developer names, with the plain tools, and never creates a new one:

```sh
xcrun simctl boot <udid>            # a simulator you named
xcrun simctl bootstatus <udid>
emulator -avd <avd-name>            # an AVD you named
```

A missing command alone does not mean that. `brew upgrade` removes `dibs` while it installs the new version, for 4 to 25 seconds
in five measured upgrades, and other agents keep their leases in that time. The sign that `dibs` is set up is its registry,
`leases.db` in `$DIBS_HOME`, else `$MACHINE_HOME`, else `~/.machine`. Where that file exists, the skill tells the agent to wait
a minute and try again, up to five times, and then to stop and tell you, without a device. When you uninstall
`dibs`, run `dibs skill remove` first and delete that file and `~/Library/Application Support/dibs`, or agents keep waiting for the command, scripts keep stopping and the
[hook](#claude-code-hook-optional) keeps refusing.

The fallback contract: the selector names stay the same, so a note such as `ios:iphone` or `android:phone` in a project
still says what kind of device it wants, and the device is the one the developer names. Exit 2 means busy, and it
comes from `dibs take`; the script below passes it on with `|| exit $?`. Without `dibs` nothing can tell who booted a
simulator, so the script uses the device it was given.
A project script that works with and without the tool:

```sh
if command -v dibs >/dev/null 2>&1; then
  RUN="e2e-$$"   # one owner for the whole script, also inside $(...) and outside git
  dibs take ios:iphone --boot port --run "$RUN" || exit $?   # exit 2: busy, pick another device
  trap 'dibs give --run "$RUN"' EXIT
  SIM=$(dibs env --run "$RUN" | sed -n 's/.*"udid": "\(.*\)".*/\1/p' | head -1)   # the leased simulator
elif REGISTRY="${DIBS_HOME:-${MACHINE_HOME:-$HOME/.machine}}/leases.db"; [ -e "$REGISTRY" ]; then
  echo "this shell does not find dibs, but its registry is on this Mac. An upgrade can be running: try again in a minute." >&2
  echo "If you removed dibs on purpose, delete $REGISTRY" >&2
  exit 1
else
  SIM="${SIM:?set SIM to the simulator udid you were told to use}"
  echo "tip: install dibs to avoid clashes with other agents: brew install alexxbo/tap/dibs" >&2
fi
```

A `--run` lease does not end with its process. If the script is killed before its `trap` runs, give the lease back with
`dibs give --run <id>`; `dibs list` shows the id.
