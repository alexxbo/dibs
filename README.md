# dibs

**Keeps coding agents on one Mac from using the same iOS Simulator, Android emulator or port.**

[![CI](https://github.com/alexxbo/dibs/actions/workflows/ci.yml/badge.svg)](https://github.com/alexxbo/dibs/actions/workflows/ci.yml)
[![Release](https://img.shields.io/github/v/release/alexxbo/dibs?include_prereleases)](https://github.com/alexxbo/dibs/releases)
[![License: MIT](https://img.shields.io/github/license/alexxbo/dibs)](LICENSE)
![Node 24+](https://img.shields.io/badge/node-24%2B-green)
![macOS](https://img.shields.io/badge/macOS-supported-blue)

[Install](#install) · [Use with agents](#use-with-agents) · [Commands](#use) · [Exit codes](#exit-codes) · [Contributing](CONTRIBUTING.md) · [Support](#support)

dibs is a command-line tool for macOS. An agent runs `dibs take` before it uses a simulator, an emulator, a cabled phone or a port. Until the agent gives it back, dibs does not give it to anyone else. Another agent gets a different one, or the answer "busy" with the name of the holder.

The name comes from the English phrase "to call dibs on something": to claim it before anyone else does.

## The problem

Several coding agents work on one Mac, each on its own branch. Each agent starts its app, and all of them find the same simulator. Agent B installs its build over the build of agent A in the middle of a test. Agent A then searches for a bug that its code does not have.

Ports have the same problem: two Metro servers cannot both use port 8081.

## Who it is for

- You run two or more coding agents, such as Claude Code, Codex or Cursor, on mobile apps on one Mac.
- You test by hand on a Mac where agents or CI jobs also run.

If only one person or one agent uses the Mac at a time, you do not need dibs. dibs works on one Mac and does not connect several. It works by agreement: it cannot stop a program that does not ask it. For Claude Code, an optional [hook](#claude-code-hook-optional) refuses the usual commands that start, stop or wipe a device by hand.

## Example

Two agents work in two git worktrees, `app-login` and `app-search`:

```sh
# Agent A takes a free iPhone simulator and a free port. dibs starts the simulator.
dibs take ios:iphone port --boot
dibs env                 # shows the simulator's id and the port number to use

# Agent B runs the same command and gets another simulator and another port.
dibs take ios:iphone port --boot

# Agent B asks for the simulator of agent A. The answer is "busy", with exit code 2.
dibs take <id>           # busy: <id> (checkout /Users/you/app-login)

# Agent A is done. dibs shuts the simulator down, and anyone can take it again.
dibs give
```

## Install

```sh
brew install alexxbo/tap/dibs
dibs skill install       # tells your coding agents to use dibs
```

The second command writes a skill, a short instruction file that Claude Code, Codex, Cursor, Gemini CLI and other agents read. It changes no file of your projects. If your agent runs in a sandbox, read [Sandboxes](#sandboxes) first.

dibs is not on npm yet, and the npm package named `dibs` is a different tool: the package of this one is `dibs-cli`, and it installs the command `dibs`. The name `dibs-cli` on npm holds at most a placeholder that installs no command, so do not install it by that name. To install without Homebrew, use the tarball of a [release](https://github.com/alexxbo/dibs/releases):

```sh
npm install -g --allow-remote=all https://github.com/alexxbo/dibs/releases/download/v<version>/dibs-cli-<version>.tgz
```

npm 12 and later refuse a package from a URL without `--allow-remote=all`.

### Requirements

- macOS.
- Node.js 24 or later. Homebrew installs it together with dibs; on an older Node, dibs says so and exits 1. The registry uses the built-in `node:sqlite`, so there is no native dependency.
- For iOS Simulators: Xcode.
- For Android emulators: the Android platform tools and the Android Emulator package. `adb` must be on your `PATH`.
  dibs finds `emulator` in the SDK folder (`ANDROID_HOME`, `ANDROID_SDK_ROOT`, else `~/Library/Android/sdk`), but runs
  `adb` by name. For the default SDK folder, add `export PATH="$HOME/Library/Android/sdk/platform-tools:$PATH"` to your
  shell profile.

You need the tools only for the platform that you use.

## What dibs does

- **Finds your devices.** It lists the simulators, emulators and cabled phones that this Mac already has. It never creates one. [Devices and selectors](#devices-and-selectors)
- **Starts and stops them.** `--boot` starts a device and waits until it is ready. `dibs give` shuts down only what dibs started. [Booting](#booting-limits-and-idle-shutdown)
- **Starts an emulator from a saved state.** `dibs save` saves an Android emulator that you hold and that dibs started. `--boot --saved` starts it from that state and discards later changes. [Saved states](#starting-an-emulator-from-a-saved-state)
- **Limits how many run.** By default dibs starts no more devices when 4 already run, or when their estimated memory would pass half of the Mac's memory. [Limits](#booting-limits-and-idle-shutdown)
- **Frees what a finished agent left.** A lease (the record of who holds a device) ends when its worktree is deleted. Outside git, it ends when the process that took it exits. [Owners](#owners-and-how-long-a-lease-lives)
- **Limits heavy commands.** `dibs run --pool <name> -- <command>` waits for a free slot of a pool that you set in `inventory.yaml`. Two large builds then do not run together. [Settings](#settings-in-inventoryyaml)
- **Answers in JSON.** Each kind of failure has its own exit code, so a script can react to it. [Exit codes](#exit-codes) · [JSON shapes](#json-shapes)
- **Runs no background service.** All leases are in one SQLite file in `~/.machine`.

## Use with agents

One skill tells an agent to take a device before it uses one and to give it back. It lives in your home folder, not in
any project, and one command adds or removes it:

```sh
dibs skill install            # writes the skill; --dry-run shows what it would do
dibs skill remove             # deletes it again; --dry-run works here too
```

It writes `~/.agents/skills/dibs` (read by Codex, Gemini CLI, OpenCode, GitHub Copilot and Cursor) and
`~/.claude/skills/dibs` (Claude Code). A folder of that name that differs from the shipped skill is moved to
`~/.machine/skill-backups` first (`$DIBS_HOME/skill-backups`), on install and on remove. Run `dibs skill install`
again after an upgrade to refresh it; `dibs doctor` reports an installed skill that differs from the shipped one. No file of any project changes.

The skill tells the agent to run `dibs take --boot`, to use only the udid, serial and ports it gets back from `dibs env`,
never to boot or create a device by hand, and to run `dibs give` when it is done. The agent passes `--run <id>` when
another agent may share its git worktree, because agents in one worktree are [one owner](#owners-and-how-long-a-lease-lives),
and when it works outside a git worktree, because the default owner there is the shell that called `dibs`, which a tool
that starts a new shell for every command loses at once.

The skill also has the launch commands for an Expo or React Native app, its Metro port and Maestro on the leased device.

### Claude Code hook (optional)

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

Everything on a machine without `dibs` goes through. The hook runs with `node` from your `PATH`. The Homebrew install of
`dibs` does not put one there: add `$(brew --prefix node@24)/bin` to your `PATH`, or install Node another way. Without it
Claude Code reports a hook error and runs the command.

```sh
claude plugin marketplace add alexxbo/dibs
claude plugin install dibs-guard@dibs
claude plugin marketplace remove dibs     # removes the marketplace and the plugin
```

### Sandboxes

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
  `cd app && dibs take port`.
- Codex 0.180.0 and Gemini CLI 0.74.1: `take port` works and sees the ports that processes outside the sandbox use. Other takes
  were not run there.

## Use

```sh
dibs take ios:iphone                      # a free iPhone simulator, newest iOS runtime first
dibs take ios:iphone@27 android:phone     # an iPhone on iOS 27 and an Android phone, both or none
dibs take ios-sim port                    # inside a git worktree: leased to that worktree
dibs take ios-sim port port+4000          # Metro port and the Maestro port 4000 above it
dibs take ios-sim --wait 120              # retry for two minutes while it is busy
dibs take ios-sim port --run 123456       # a CI run takes a simulator and a free port
dibs give --run 123456                    # give back everything of the run
dibs take 'pixel|pixel-2'                 # the first free of the two
dibs take ios-sim --human --note "manual test"   # you, by hand
dibs give --force ios-sim                 # you, after a lease of an unknown owner got stuck
dibs adopt ios-sim                        # lease a simulator that someone booted without a lease
eval "$(dibs env --format sh)"            # DIBS_DEVICE_<ID>, DIBS_PORT, DIBS_PORT_PLUS_4000 ...; unsets old ones
dibs env                                  # the same as JSON
dibs take ios:iphone --boot               # lease a simulator and boot it; give shuts it down again
dibs take android:phone --boot --headless # an emulator without a window
dibs save Pixel_10                        # save the state of an emulator you hold and booted with dibs
dibs take Pixel_10 --boot --headless --saved   # start it from that state; later changes are discarded
dibs give --keep-booted                   # give back, leave what dibs booted running
dibs reap                                 # shut down what dibs booted and nobody held for limits.idle_minutes
dibs prune                                # drop the leases of dead owners now (take, list and doctor do it too)
dibs run --take ios:iphone --boot -- npm run e2e   # leases and boots for the command, ends them after it
dibs doctor [--fix]                       # sweep dead owners, flag old leases and pool slots, unleased devices, unavailable simulators, unusable runtime images, an old agent skill
dibs doctor --delete-unavailable --delete-stale-runtimes   # delete what doctor flagged (each flag deletes one kind)
dibs list                                 # leases and pool holders
dibs devices                              # discovered devices with class, boot state, serial and lease
dibs run --pool native-build --timeout 1200 -- xcodebuild ...   # waits for a slot, then runs
dibs disk                                 # free GB against the inventory thresholds
```

### Devices and selectors

A device is named by its id (a simulator's udid, an AVD name, a phone's serial, or an id you pinned), or by a class:

| Selector | Matches |
| -------- | ------- |
| `ios:iphone`, `ios:iphone@27` | an iPhone simulator with the iPhone product family and exactly one integrated display, optionally on iOS 27 |
| `ios:ipad` | an iPad simulator |
| `android:phone` | an AVD whose smallest width in `config.ini` is under 600 dp |
| `android:tablet` | an AVD with 600 dp or more; an AVD whose `config.ini` cannot be read has no class |
| `tag:<name>` | a device you tagged in `inventory.yaml` |

Give back leases held under a `devices:` id or a pin before you remove or rename it in `inventory.yaml`. While such a
lease is held, it keeps the old name: the device stays busy for others, `devices` shows that lease on it, and `give` and `save` take
the new name. `dibs env` and `dibs run` name its device by the id that the device has now, not the device that got the old id.
If you rename the id of a device you hold and take it again, you hold it under both ids, and dibs shuts it down only after you give both back.
If you move the id to another device and take it again, one lease holds both devices, and its give shuts down each that dibs booted. When that
other device runs, dibs did not boot it and you do not hold it, the take exits 6, as for any device someone else booted.
If an id that another owner holds moves to a device you hold, you can still take that device again, and `give` of that id gives back your
lease. When your lease has an old id of the device as its name, the take answers with a second lease, named by the udid, AVD name or serial:
give both back, as a `give` of the moved id does.
If an id that another owner holds moves to a device that nobody holds, you can take that device. Your lease is then named by its udid, AVD name
or serial, because the id is still the name of the other lease. `give` takes that name and the id. A lease that dibs 0.3.0 or older took says
which device it holds only if dibs booted that device, and a lease of a listed Android phone without a serial never does. While somebody else
holds such a lease, every device that has its name stays busy, and so does every device whose id has moved to it from another lease.
`dibs doctor` flags a device that runs without a lease (`booted-without-lease`) also when its id is the name of a lease of another device, and
names it by its udid or AVD name. While anybody holds a lease that does not say which device it holds, it flags no device whose id has moved.

A class takes the first free match: your own lease, then a free device dibs booted, then a shut-down device, newest iOS
runtime first. A device someone booted without a lease is skipped; `dibs adopt` leases it. A class matches simulators and emulators only; lease a
cabled phone by its udid or serial. A cabled iOS device gets a class only when its name starts with iPhone or iPad.

Each class, tag or `a|b` of one take gets a device of its own. When they overlap, as `ios:iphone ios:iphone@27` do, dibs shares
the free devices out so that each gets one, in whatever order you write them. The take is busy only when no such split exists.

`dibs take a b port` takes every resource or none of them. dibs never creates or clones a device, and deletes one only when
you pass a `doctor` delete flag. It reads the state of the machine with `xcrun simctl`, `plutil`, `xcrun xctrace`, `emulator`, `adb` and `lsof`.
If a tool that the take needs is missing or does not answer, the take fails with its own error instead of guessing that nothing runs.

### Ports

`port` returns the first port of your range that no lease and no listening process holds, and the same port again to the
same owner. The range is 19000 to 19999 unless you change it. `port+4000` adds the port 4000 above it (Maestro next to Metro).
What frees a port (`give`, the end of a `dibs run`, `doctor --fix`) also frees the ports taken above it this way.

If you hold several ports, `port+N` counts from the one that already has a port taken above it this way, else from the lowest. `env`
names that same port `DIBS_PORT`, so `DIBS_PORT_PLUS_4000` is always `DIBS_PORT` plus 4000. `DIBS_PORTS` lists every port you hold.

One port never serves two purposes: `take port port port+1` answers with three ports. If you already hold a port and the one N
above it is yours for something else, or would be past 65535, the take exits 7 and leases nothing.

### Owners and how long a lease lives

| Owner | How it is chosen | The lease ends |
| ----- | ---------------- | -------------- |
| checkout | inside git, the real path of the worktree root; in a submodule, that of the checkout around it (or `--checkout <path>`) | when the path is gone; `doctor` flags one older than 24 h |
| process | outside git, the process that called `dibs`, named by pid and start time | when that process exits, or later, when the `dibs run --take` that uses the lease and its command have ended; a reused pid does not count |
| run | `--run <id>` | at `dibs give --run <id>`; `doctor` flags one older than 24 h |
| human | only with `--human` | at `dibs give`; `doctor` flags one older than 24 h |

Inside git the owner is the worktree, not the agent. All agents that work in one worktree are one owner: an agent and its
subagent, or two sessions in one folder. The second `take` of a class or a port exits 0 with the device and port that the
first one got, and a bare `dibs give` from either is for the whole worktree: it gives back every lease and shuts down what
dibs booted. An agent that may share its worktree passes its own literal `--run <id>` to every `take`, `env` and `give`,
and also to `save`, `adopt` and `run`.

A submodule, at any depth, belongs to the checkout around it, so agents in two submodules of one checkout are one owner too. A
separate repository inside the checkout, or a linked worktree there, is an owner of its own. `--checkout <path>` names exactly
that folder, in any letter case when the disk ignores case.

`dibs give` prints the leases that it gave back. From another folder (a separate repository inside the checkout, a folder outside git) or with
another `--run` id than the take, it acts for that other owner: your leases stay. If that owner holds nothing, it prints an
empty list, `{ "leases": [] }`, and exits 0. Check the list.

Every `take`, `list` and `doctor` first drops the leases of dead owners, inside the same write transaction. One such lease
stays: that of a dibs killed while it shut a device down ([below](#booting-limits-and-idle-shutdown)). There is no timeout
and no queue. `doctor --fix` frees old run leases; it never frees a human lease or an old checkout lease.

A path is gone only when the system says that nothing is there. A folder that dibs may not look into keeps its lease, and so
does a checkout on a volume that is not mounted now, wherever it was mounted when you took the lease. If the volume does not come
back, give the lease back with `--force`.

When a `dibs run` or a `take --boot` dies without an answer (SIGKILL, a crash, a restart of the Mac), its lease stays.
The command of the run can still be in progress, so dibs does not free the lease. `doctor` flags it (`dead-run-lease`): check
that nothing uses the device, then `dibs give --force <resource>`. A lease of a process owner, outside git, also ends by itself
once that process has exited and so has the command of the run.

`give` takes a resource by the name `dibs list` shows and, for a device, by every name `take` accepts: its id, pinned id,
udid, AVD name or serial. When `dibs list` shows a name for the lease of another owner, and `inventory.yaml` now has that id on a device you
hold, `give` means your lease. With `--force` and no owner it means the lease that `dibs list` shows under that name.

`give` also takes the other words of a `take`: a class, `tag:<name>`, `a|b`, `port` and `port+4000`. Such a word means only leases of
the owner that gives them back. `--force` without `--run`, `--checkout` or `--human` has no owner, so it needs the device or port
itself. If more of your leases match than you named, `give` exits 1, names them and gives nothing back. After
`dibs take ios:iphone ios:iphone`, give both back with `dibs give ios:iphone ios:iphone`, or name one by its id. When you moved a pin
to another device and took it again, one lease holds both devices: a `give` of only one of them also exits 1 and names the lease, which
you give back by its own name.

A process owner is the parent of `dibs`, which is usually a shell. A tool that runs each command in a fresh shell
should use `--run <id>` or work inside a git worktree. Outside git, a `dibs` call inside `$(...)` or in the background can
belong to a short-lived subshell: it sees none of the script's leases, and a lease it takes ends with it. There, pass the
same `--run <id>` to every `take`, `env` and `give`.

`dibs run --take` needs no `--run` there: `dibs run --take phone -- npm test &` keeps the phone until its command ends, also when
the script that started it ended before. What the command takes itself stays at least as long, also when the script
held it already. The script's other leases end with the script. Outside git, a `dibs` call that the command makes
without an owner flag has the owner of the run: `dibs env` shows the run's leases, and a bare `dibs give` gives back all that this
owner holds. Only a run with `--human` does not pass its owner on. Inside a git worktree the owner of a call is that worktree, as always.

dibs exits 1 rather than act for an owner you did not mean: when `--run` or `--checkout` is empty, and when `--checkout`
names a path that does not exist (`give` and `env` accept a removed worktree). Without an owner flag it also exits 1 when
git cannot say whether the folder is in a worktree (it refuses the repository, is not on `PATH`, does not answer in 30 s, or
the folder is inside `.git` or a bare repository), and, outside git, when the process that called it has already ended. A
launchd job that runs `dibs take` directly outside git therefore needs `--run`. `dibs run` does not: when its caller has ended, the run
itself owns the leases. A `dibs run --pool` without `--take` holds no lease, so the default owner never stops it. Registry and inventory live in `$DIBS_HOME`, else
`$MACHINE_HOME`, else `~/.machine`. A registry written by an earlier version is upgraded in place on first use and
keeps its leases.

Leases never wait unless you pass `--wait`: a busy resource fails at once with the holder named, so an agent can pick another
device. `--wait <sec>` retries the same take for you, with no queue, also after exit 11 (the registry stayed locked). `dibs run` waits for a free pool slot up to `--timeout` seconds (default 1800) and exits with the
command's own code. A nested `dibs run` of a pool the process tree already holds runs at once. A slot of a dead holder
is freed, also when another program has the holder's process id by now.

Nest different pools in one fixed order everywhere, for example always `build` outside and `test` inside. Two runs that nest them in
opposite order wait for each other: each holds the slot that the other one needs. dibs does not detect this. The first inner run whose
`--timeout` passes exits 5, by default after 30 minutes.

A slot has no time limit. `doctor` flags one held for 24 hours or more (`old-pool-slot`), and it is free when the process it names ends.
dibs 0.3.0 and older did not record when that process started, so such a slot can stand on a process id that another program has now.
`doctor --fix` frees a slot like that after 24 hours, also when its command still runs.

`dibs run [--take <selector>] [--pool <name>] -- <command>` holds the leases and the pool slot for as long as the command runs,
then kills the command's whole process group, so a build tool's leftover children cannot keep a device or port busy.
When a device of `--take` is busy, the call fails at once with exit 2; `--wait <sec>` retries it, as for `dibs take`.
`--note <text>` is stored with the leases. `--timeout` is only the wait for the pool slot; it does not end the command. A flag that would do
nothing is refused with exit 1: `--timeout` without `--pool`, and `--wait`, `--note`, `--boot` or `--keep-booted` without `--take`.

With `--take`, the command gets the `DIBS_` variables of everything its owner holds when it starts, and none that it would
inherit for a device or port. That includes a device the owner took in another shell while the run waited or booted. When the
tools of one platform do not answer, the command starts without the variables of the devices that only they can name, and
stderr names the platform.

When the command ends, `dibs run` gives back what `--take` leased, and shuts down the devices among it that dibs booted,
unless you pass `--keep-booted`. That includes a device that the command itself gave back and took again for the same
owner, and a `port+N` that the command took above such a port. Any other device the command leased stays leased.

A device or port that the same owner got in another shell while the command ran, with `take` or `adopt`, stays leased until
someone gives it back, and the device keeps running. One that another `dibs run` uses, or that a `take --boot` still waits
for, is left to that call. dibs knows its command's own calls by the variables `DIBS_RUNS` and `DIBS_RUN_OWNERS`, which it sets for the
command. If the command clears its environment and then takes the device, dibs counts that as another shell.

To stop a command early, send SIGTERM to `dibs`. It passes the signal to the command's process group and waits up to 10
seconds. Then it ends what is left of the group with SIGKILL and waits up to 5 seconds until that is gone. After that it
gives back its leases and frees the slot. A command that cleans up in time keeps its exit code; a command that SIGKILL
ended gives 137. What a finished command leaves behind gets the same 10 seconds. A nested `dibs run` waits half as long
as the run around it, so it ends its own command first. SIGINT, SIGHUP and SIGQUIT (`Ctrl-\`) are passed on with no time limit.

No program can act on SIGKILL. If `dibs run` itself gets it, the command runs on. Its pool slot is freed when it ends. What
happens to the leases from `--take` is under [Owners](#owners-and-how-long-a-lease-lives); `dibs give`, with the same `--run <id>`
if you passed one, gives them back.

If the registry stays locked for 15 seconds while `dibs run` records the command it just started in the pool, it ends the
command in the same way, gives back its leases and exits 11, whatever the command's own code is.

SIGTERM, SIGINT (Ctrl-C), SIGHUP or SIGQUIT stops a `take --boot` that waits for a device or boots it, and a
`dibs run --take`, with or without `--boot`, that has not started its command yet. dibs shuts down what the call started, gives back
what it leased and exits 143, 130, 129 or 131; `run` does not start its command. A device that another owner has leased
since, or that a later call of the same owner took again after a give, stays with that holder. A device or port that another
call of the same owner uses stays too (see "Overlapping calls" below). This takes a few seconds, so a caller that also sends
SIGKILL should wait 15 seconds first.

### Booting, limits and idle shutdown

`dibs take ios:iphone --boot` runs `simctl boot` and `simctl bootstatus -b`. `dibs take android:phone --boot` starts the
emulator on a free even console port from 5554 with `-no-snapshot-save`, waits for `sys.boot_completed` and checks the
serial's AVD name before it answers.

`--boot` boots a device only when it is shut down, or when it is an emulator its last holder left running (below). A
device someone else booted is still refused with exit 6, and a device you hold that already runs is left alone, except
that `--saved` restarts an emulator from its state, and that a device whose boot has not finished is not taken for booted (both below). dibs
records each device it boots in the registry before the boot starts, with the emulator's console port and serial
(`dibs env` prints it as `DIBS_SERIAL_<ID>`). If a boot fails, dibs shuts down what that call started, gives back what
it leased and exits 13. A device that was already running stays on, and its idle time starts again, unless the call had
already ended it to start it again. dibs leaves alone a
device that another owner has leased since, or that a later call of the same owner took again after a give. The devices
the call had not started yet are free for the next take. A call whose lease is gone starts nothing more and exits 13, also
when the lease ends while the last device boots; `run`, also without `--boot`, then does not start its command. After
`give --keep-booted`, or when the owner is gone, the device stays running until a take gets it or `limits.idle_minutes` pass.

Overlapping calls of one owner share a lease: the second call, a `take`, an `adopt` or a `dibs run`, gets the one that the
first call took. If the first call then fails, gets a signal or is a `dibs run` that ends, it leaves the leases and devices
that the second call got or still waits for. With `--boot`, the second call also starts what the first had not started yet.
If all of them fail, the last one shuts down what they started and gives back what they leased. A `dibs run` that shares such
a lease uses it until its command ends.

`--headless` starts an emulator with `-no-window -gpu swiftshader_indirect`; it is also the default outside a graphical
session (over ssh, from a daemon). A simulator has no window of its own, so `--headless` changes nothing for iOS: dibs
never opens Simulator.app.

What an emulator prints goes to `emulator-<avd>.log` in the registry folder, a new file at each start. The log of the
start before it is kept as `emulator-<avd>.log.1`.

An emulator that its last holder left running (with `--keep-booted`, or because the owner died) still has that holder's
apps open. If dibs booted it less than `limits.boot_timeout_sec` ago (default 300), `take --boot` ends it and boots it
again for the next holder. A retry of your own take does not restart it. An older emulator is handed over as it runs and
is not in the `booted` list. For a fresh start, give it back without `--keep-booted` and take it again.
A call that meets an emulator while it ends waits up to 5 seconds for it, then exits 8.
A simulator is always handed over as it runs. A restart ends what runs and then starts the emulator as `--boot` always
does (below: with or without a saved state). dibs never wipes a device.

While dibs shuts a device down, it holds the lease itself, with the note `dibs is shutting it down`. A simulator takes a
few seconds, an emulator one or two and longer on a loaded Mac. `give`, `reap` and the end of `dibs run` answer when the device is
down. Until then a take or an adopt is busy (exit 2); `take --wait` gets the device after it. An emulator that dibs has not
seen end within a minute counts as a failed shutdown: the lease goes back, and the next `take`, `give`, `doctor` or `reap` tries again.
If dibs is killed before the device is down, its lease stays, and the next `take`, `give`, `doctor` or `reap` that `simctl` or `adb`
answers ends the device and the lease. `list`, `devices`, `prune` and `adopt` leave both as they are, so an `adopt` is busy until then.
After a failed boot the lease stays with its owner until the device is down, and a take or an adopt is busy for that owner too.

When a boot fails and the shutdown after it fails too, a lease that its owner had before that call stays. The next `take`, `give`, `doctor`
or `reap`, of any owner, then tries the shutdown again under that lease.

A device can also run on although no call has seen its boot finish: when that shutdown fails as well, when dibs got SIGKILL during the boot,
when another call of the owner got the device before the boot failed, or when a `take --boot` ended before it restarted an emulator and the
next holder got that one without `--boot`. `take --boot` then waits until the device has booted, however long ago the boot began. When that takes longer than `limits.boot_timeout_sec`, it exits 13 and shuts the device down, unless another call of the
owner uses it; the next `take --boot` boots it again. A `take` without `--boot` and an `adopt` answer with the device as it runs, and `reap`
leaves it to its holder.

No daemon watches the clock: `take`, `give`, `doctor` and `reap` shut down idle devices first. When `simctl` or `adb` does not
answer, the devices of the other platform are still shut down, and `reap` then exits 8. An emulator that `adb` leaves out of one
answer keeps its record while its console port is in use. A device dibs booted that has neither a lease nor an idle time gets
its idle time from the next of these calls. An emulator is
killed by its recorded serial only when `adb -s <serial> emu avd name` still answers with the AVD dibs started.

The cap and the memory budget count every booted simulator and emulator, whoever booted it. A boot past either is refused
with exit 14. When a call takes no device of a platform whose tool is broken or does not answer, the boot goes on: of that platform,
dibs counts only the devices it booted itself, and says so in a warning.

Limits go in `inventory.yaml`:

```yaml
limits:
  max_booted: 4          # simulators and emulators running at once, whoever booted them
  memory_budget_gb: 18   # default: half of hw.memsize
  cost_gb: {ios: 3, android: 4}   # what one booted device counts for
  idle_minutes: 30       # 0 never shuts down
  boot_timeout_sec: 300
```

The default costs are measured, not guessed: on a 36 GiB Apple silicon Mac with iOS 27.3 and Android 16 images, system memory in use rose by about 3.5 GB for an iPhone SE
simulator and 3.8 GB for a Pixel 10 emulator booted headless. A device that has run for a while uses more.

### Simulators and runtimes that `doctor` flags

`doctor` also reads `simctl`: it flags simulators whose runtime is gone (`unavailable-simulator`) and runtime disk images in
state Unusable (`stale-runtime-volume`, with their size), except an entry that shares its image with a usable runtime: deleting that frees nothing. It deletes nothing unless you pass `--delete-unavailable`
(`simctl delete <udid>`) or `--delete-stale-runtimes` (`simctl runtime delete <id>`). When one of them cannot be deleted, `doctor`
still tries the others, and the one that is left stays a finding with the error in its message.

### Starting an emulator from a saved state

A holder of an Android emulator can save it as it is now, and a later holder can ask to start from there:

```sh
dibs take Pixel_10 --boot --headless --run setup
# set the emulator up: sign in, install, change settings
dibs save Pixel_10 --run setup
dibs give --run setup

dibs take Pixel_10 --boot --headless --saved    # apps, data, settings and files are as they were saved
```

**`--saved` discards everything on the emulator that came after the save.** Without the flag dibs starts an emulator as it
always did: from its quick-boot state `default_boot` when the AVD has one that loads, which returns it to that state, and
otherwise from its disk with everything kept. The flag
works with `take --boot` and `run --boot`, only for Android emulators, never for simulators or cabled devices.

- **One state for each way of starting.** An emulator without a window renders in software, one with a window as its AVD
  says, and a state saved with one does not load with the other. `dibs save` writes the state of the way the emulator runs
  now, as the snapshot `dibs_headless` or `dibs_window`, and replaces the one before. It leaves the emulator's own
  `default_boot` alone. A class or `a|b` with `--saved` takes only an emulator that has the state asked for.
- **Every `--saved` call restores again.** A running emulator is ended first and started from the state, also one that you
  hold, so a repeated call discards what you did since the last one. dibs does not end an emulator that it did not start:
  such a call fails.
- **It does not take an emulator from under your other calls.** While another `dibs run` or `take --boot` of the same owner
  uses the emulator, the call is busy (exit 2; `--wait` retries it). A restore that such a call is still making is joined
  instead. The command of a `dibs run` can restore the emulator of that run.
- **It fails rather than hand over an emulator that was not restored** (exit 13): when there is no state, or when the state
  does not load. An emulator **deletes a state that it cannot load**, so save it again. Expect that after an update of the
  emulator or of the system image, or a change of the AVD's hardware settings.
- **Disk.** A state holds the emulator's memory: 3 to 4 GB for a Pixel 10 AVD. To remove one, delete
  `snapshots/dibs_headless` or `snapshots/dibs_window` in the AVD's folder.
- The saved state is as private as the emulator it was made from: whoever takes it with `--saved` gets its sign-ins.

### Settings in `inventory.yaml`

`inventory.yaml` is optional. Create `inventory.yaml` in the registry folder (`$DIBS_HOME`, else
`$MACHINE_HOME`, else `~/.machine`) only to override the defaults (exclude a
simulator you use yourself, pin an id, tag devices, change the port range, pools or disk thresholds). See
[`inventory.example.yaml`](inventory.example.yaml). A file that lists `devices:` is the old hand-kept inventory and
still works: only the devices it lists can be leased, under their listed ids. A `pin` of a listed device is a second
name for it.

A simulator udid can be in upper or lower case, in the file and on the command line. The udid of a cabled iPhone or iPad
that has a dash can too. All other names must match exactly.

dibs refuses the whole file, with exit 1, when a key is unknown, when one name could mean two devices, when a device is
listed or pinned twice, or when a udid, AVD name or number is not one that dibs can use. The message says what to fix.

### Exit codes

| Code | Meaning |
| ---- | ------- |
| 0 | Done |
| 1 | Usage error or other failure |
| 2 | Busy: another owner holds a resource, dibs is still shutting the device down, or other calls booted or shut it down each time this one looked |
| 3 | Not a known device, or a class that matches no device |
| 4 | Not the owner of a lease |
| 5 | Pool timeout |
| 6 | Booted without a lease |
| 7 | No free port |
| 8 | A probe failed: `simctl`, `adb` or `lsof` is missing, failed, did not answer in 10 s or gave unreadable output. A `take --boot` or `run --boot` does not need the tool of a platform it takes no device of |
| 9 | `give` or `save` of an id that holds no lease, or `give` of a class or port word that matches no lease of yours; nothing was released or saved |
| 10 | `doctor` has findings |
| 11 | The registry stayed locked for 15 s; run the call again. After `take --boot` or `dibs run`, check `dibs list` first and give back what is still yours; the command of `dibs run` may have run already |
| 12 | `adopt` of a device that is not booted; `save` of an emulator that dibs did not start or that has not finished booting |
| 13 | `take --boot` or `dibs run`: the device did not boot, its lease ended while dibs booted or before the command started, or with `--saved` it could not be started from its saved state; nothing it started or leased is left, except a device whose lease it had lost by then, or what another call of the same owner uses |
| 14 | `take --boot`: the boot would pass `limits.max_booted` or the memory budget |
| 15 | `save`: the emulator did not save its state |
| 129, 130, 131, 143 | SIGHUP, SIGINT, SIGQUIT or SIGTERM ended `take --boot` before the device was ready, or `dibs run --take` before its command started; what is left is as for 13 |

`dibs run` otherwise exits with the command's code, or 128 plus the signal number when a signal ended it.

### JSON shapes

Four commands print text instead: `env --format sh` prints shell exports, `--help` the usage text, `--version` the
version, and `run` prints the command's own output. `dibs` without a command also prints the usage text, and exits 1.

Success prints JSON on stdout:

```json
{ "leases": [ { "resource": "ios-sim", "owner_type": "run", "owner_id": "123456", "note": null, "taken_at": "2026-01-01T10:00:00.000Z", "base_port": null } ] }
```

- `take` and `give` print `{ "leases": [...] }` with the leases taken or given. `take --boot` adds `"booted": [ { "resource", "platform", "serial" } ]` for the devices it booted (`serial` is null for iOS), and `"warnings": [...]` when the cap could not count the running devices of a platform the call takes no device of (`dibs run` prints them on stderr); `give` adds `"shutdown": [ { "resource", "ok", "error"? } ]` when it shut down a device. A shutdown that failed exits 8 and is retried by the next `reap`. The `resource` of a shutdown is the id the device was leased under; it is the udid or AVD name when that lease held more than one booted device, or when somebody has leased another device under that id since. One of several devices that is also leased under its udid or AVD name keeps the id. A port lease has `resource` `port:<number>`.
- `list` prints `{ "leases": [...], "pools": [ { "pool", "pid", "owner_type", "owner_id", "command", "started_at" } ] }`.
- `devices` prints `{ "devices": [ { "id", "platform", "type", "class", "name", "runtime"?, "state", "udid"?, "avd"?, "serial"?, "tags"?, "alias"?, "lease": <lease or null> } ], "warnings": [...] }`. `class` is null when the device fits no class; `state` is `booted`, `shutdown` or `transitional`, and `unknown` for a device of a `devices:` list that discovery does not find, whose `class` is `null` and `name` is its `id`; `alias` is the `pin` of a device of a `devices:` list, whose `id` stays the listed one; the `resource` of `lease` is the name that the device was leased under, which differs from its `id` after a rename; a platform whose tool is not installed, or does not answer, is left out with a warning.
- `adopt` prints `{ "leases": [<lease>] }`.
- `save` prints `{ "resource", "state", "serial" }`; `state` is `dibs_headless` or `dibs_window`.
- `env` prints `{ "owner", "devices": [ { "id", "platform", "type", "udid"?, "avd"?, "serial"?, "booted_serial"? } ], "ports": [ { "port", "derived_from" } ] }`, plus `"warnings"` when a platform of a lease could not be listed; with `--format sh` it prints `export` lines, after one `unset` line for the `DIBS_DEVICE_*`, `DIBS_SERIAL_*`, `DIBS_PORT` and `DIBS_PORT_PLUS_*` variables of the caller that the owner no longer holds. Two held ids that differ only in case or punctuation would share a variable: neither is set, and `dibs` says so on stderr.
- `reap` prints `{ "shutdown": [ { "resource", "ok", "error"? } ] }`, with `resource` as in `give`.
- `doctor` prints `{ "swept": [...], "fixed": [...], "freed_slots"?: [<pool slot, as in list>], "deleted"?: [ { "kind", "id" } ], "findings": [ { "kind", "resource"?, "message", "detail"? } ] }` and exits 10 while there are findings. `deleted` is there when a delete flag had something to delete, and lists only what is gone: it is empty when every delete failed. The kind `stale-skill` names an installed agent skill that differs from the shipped one, with `detail` `{ target }`.
- `prune` prints `{ "leases": [...] }` with the leases of dead owners it dropped.
- `skill install|remove` prints `{ "dry_run": <true with --dry-run, else false>, "skill": [ { "target", "action", "backup" } ] }`; `action` is `install`, `update`, `remove`, `unchanged` or `absent`, and `backup` is the moved folder or null.
- `disk` prints `{ "path", "free_gb", "dispatch_min_gb", "run_min_gb", "dispatch_ok", "run_ok" }`.

A failure prints one JSON line on stderr: `{ "error": "busy", "message": "...", "detail": ... }`, where `error` is
`busy`, `unknown-resource`, `booted-without-lease`, `no-free-port`, `not-owner`, `pool-timeout`, `probe-failed`, `unknown-lease`, `registry-locked`, `not-booted`, `boot-failed`, `capacity`, `save-failed`, `interrupted` or `error`, and
`detail` depends on the error: the holder leases (a list) for `busy` on named resources and for `not-owner`; `{ resource }` for
`busy` on an `a|b` choice, `unknown-resource` on a resource name, `booted-without-lease`, `not-booted` and `boot-failed` (`boot-failed` adds `log` or `serial` when it has one, and `state` when there is no saved state; `save-failed` has `{ resource, state }`); `{ pool, holders }` for
`pool-timeout`; `{ tool, kind }` (kind `missing`, `timeout` or `failed`) for `probe-failed`, except a `give` whose shutdown failed, where it is the list of shutdown results `[ { resource, ok, error? } ]`; `{ resources }` for `unknown-lease`; `{ pool }` for an unknown pool; `{ running, adding, max_booted, memory_gb, memory_budget_gb }` for `capacity`; `{ signal }` for `interrupted`; absent otherwise.

dibs refuses these calls with `error` set to `error` and exit 1, before it opens the registry: an unknown command, a flag that the
command does not use (`dibs take --timeout 30`: the wait of a take is `--wait`), a word after `env`, `reap`, `list`, `devices`,
`doctor`, `prune` or `disk` (`dibs disk /tmp`: the folder goes in `--path`), a flag of `dibs run` whose `--pool` or `--take` is missing, a
flag other than `--take` given twice with a value, and seconds that are not a plain number such as `30` or `0.5`.

One JSON line on stderr is not an error: a `dibs run --pool` that waited more than a second for its slot prints
`{ "pool": "native-build", "waited_ms": 2010 }` and then runs the command. Tell the two apart by `error`, which only a failure has.

## Without the tool

Nobody has to install `dibs` to work on a project that uses it. Without the command, an agent or a developer uses the
device the developer names, with the plain tools, and never creates a new one:

```sh
xcrun simctl boot <udid>            # a simulator you named
xcrun simctl bootstatus <udid>
emulator -avd <avd-name>            # an AVD you named
```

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
else
  SIM="${SIM:?set SIM to the simulator udid you were told to use}"
  echo "tip: install dibs to avoid clashes with other agents: brew install alexxbo/tap/dibs" >&2
fi
```

A `--run` lease does not end with its process. If the script is killed before its `trap` runs, give the lease back with
`dibs give --run <id>`; `dibs list` shows the id.

## Build from source

```sh
npm install
npm test
npm run typecheck
npm run build    # compiles src to dist/; the command is dist/bin.js
```

To install the latest source without a release, pass `--install-links`: without it the install stops, because npm would
leave the global command as a link to a temporary folder that it deletes. npm 12 and later also need `--allow-git=all`.

```sh
npm install -g --install-links --allow-git=all git+https://github.com/alexxbo/dibs.git
```

## Support

[![ko-fi](https://ko-fi.com/img/githubbutton_sm.svg)](https://ko-fi.com/O8E62CO6K8)

Donations support the developer. Questions and bugs: [open an issue](https://github.com/alexxbo/dibs/issues/new/choose).
Security problems: see [SECURITY.md](SECURITY.md).

## Licence

[MIT](LICENSE).
