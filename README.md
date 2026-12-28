# dibs

**Keeps coding agents on one Mac from using the same iOS Simulator, Android emulator or port.**

[![CI](https://github.com/alexxbo/dibs/actions/workflows/ci.yml/badge.svg)](https://github.com/alexxbo/dibs/actions/workflows/ci.yml)
[![Release](https://img.shields.io/github/v/release/alexxbo/dibs?include_prereleases)](https://github.com/alexxbo/dibs/releases)
[![License: MIT](https://img.shields.io/github/license/alexxbo/dibs)](LICENSE)
![Node 24+](https://img.shields.io/badge/node-24%2B-green)
![macOS](https://img.shields.io/badge/macOS-supported-blue)

[Install](#install) · [Use with agents](#use-with-agents) · [Commands](#use) · [Documentation](#documentation) · [Contributing](CONTRIBUTING.md) · [Support](#support)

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

Once a day dibs looks up the newest version on GitHub and tells a terminal when yours is older.
[What it asks and how to stop it](docs/reference.md#a-newer-dibs).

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

- **Finds your devices.** It lists the simulators, emulators and cabled phones that this Mac already has. It never creates one. [Devices and selectors](docs/devices.md#devices-and-selectors)
- **Starts and stops them.** `--boot` starts a device and waits until it is ready. `dibs give` shuts down only what dibs started. [Booting](docs/booting.md)
- **Starts an emulator from a saved state.** `dibs save` saves an Android emulator that you hold and that dibs started. `--boot --saved` starts it from that state and discards later changes. [Saved states](docs/booting.md#starting-an-emulator-from-a-saved-state)
- **Limits how many run.** By default dibs starts no more devices when 4 already run, or when their estimated memory would pass half of the Mac's memory. [Limits](docs/booting.md#limits)
- **Frees what a finished agent left.** A lease (the record of who holds a device) ends when its worktree is deleted. Outside git, it ends when the process that took it exits. [Owners](docs/leases.md)
- **Limits heavy commands.** `dibs run --pool <name> -- <command>` waits for a free slot of a pool that you set in `inventory.yaml`. Two large builds then do not run together. [Settings](docs/devices.md#settings-in-inventoryyaml)
- **Answers in JSON.** Each kind of failure has its own exit code, so a script can react to it. [Exit codes](docs/reference.md#exit-codes) · [JSON shapes](docs/reference.md#json-shapes)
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
again after a `brew` or `npm` upgrade to refresh it. [`dibs update`](docs/reference.md#updating) refreshes a skill that you
did not edit by itself. `dibs doctor` reports an installed skill that differs from the shipped one. No file of any project changes.

The skill tells the agent to run `dibs take --boot`, to use only the udid, serial and ports it gets back from `dibs env`,
never to boot or create a device by hand, and to run `dibs give` when it is done. The agent passes `--run <id>` when
another agent may share its git worktree, because agents in one worktree are [one owner](docs/leases.md),
and when it works outside a git worktree, because the default owner there is the shell that called `dibs`, which a tool
that starts a new shell for every command loses at once.

The skill also has the launch commands for an Expo or React Native app, its Metro port and Maestro on the leased device.

### Claude Code hook (optional)

The skill asks; this hook refuses the usual commands that boot, create, shut down or wipe a simulator or emulator by hand.
It reads only the text of a Bash command, so it guards against a slip and is not a barrier.
[What it refuses and what it misses](docs/agents.md#claude-code-hook-optional).

```sh
claude plugin marketplace add alexxbo/dibs
claude plugin install dibs-guard@dibs
```

The hook needs `node` on your `PATH`, which the Homebrew install of dibs does not put there; without it nothing is refused.

### Sandboxes

A sandboxed agent needs write access to the registry folder (`~/.machine`, or `$DIBS_HOME`). In the Claude Code sandbox
also add `"dibs *"` to `sandbox.excludedCommands`; that covers a `dibs` call that is the whole command. The command you give
to `dibs run` then runs outside the Claude Code sandbox too. Inside the sandbox a `take` exits 8, and so does `dibs env` for a
simulator or emulator that dibs found. `eval "$(dibs env --format sh)"`
hides that exit code. [Settings for each agent](docs/agents.md#sandboxes).

## Use

The commands for every day.

```sh
dibs devices                              # what this Mac has, and who holds it
dibs take ios:iphone                      # a free iPhone simulator
dibs take android:phone --boot port       # an emulator, started, and a free port
dibs take ios:iphone --wait 120           # retry for two minutes while it is busy
dibs env                                  # what you hold, as JSON
eval "$(dibs env --format sh)"            # or as DIBS_OWNER, DIBS_DEVICE_<ID>, DIBS_PORT ...
dibs give                                 # give everything back; shuts down what dibs started
dibs run --take ios:iphone --boot -- npm run e2e   # take and boot for one command, then give back
dibs list                                 # leases and pool holders
dibs doctor                               # what is stale or left over
dibs update                               # install the newest dibs now
dibs update auto                          # install fixes by itself; off: do not even look for a newer dibs
```

[Every command](docs/reference.md#commands).

## Documentation

| Page | What is in it |
| ---- | ------------- |
| [Agents](docs/agents.md) | the Claude Code hook, sandboxes, projects that work with and without dibs |
| [Devices and ports](docs/devices.md) | selectors and classes, ports, `inventory.yaml`, renamed ids |
| [Owners and leases](docs/leases.md) | who holds a lease, when it ends, how to give it back |
| [dibs run and pools](docs/run.md) | leases for one command, pool slots, signals |
| [Booting](docs/booting.md) | boot and shutdown, limits, idle devices, saved emulator states |
| [Reference](docs/reference.md) | all commands, exit codes, JSON shapes |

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
