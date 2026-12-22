# dibs

**Call dibs on a simulator, an emulator, a device or a port, so agents and people stop fighting over them.**

[![CI](https://github.com/alexxbo/dibs/actions/workflows/ci.yml/badge.svg)](https://github.com/alexxbo/dibs/actions/workflows/ci.yml)
[![Release](https://img.shields.io/github/v/release/alexxbo/dibs?include_prereleases)](https://github.com/alexxbo/dibs/releases)
[![License: MIT](https://img.shields.io/github/license/alexxbo/dibs)](LICENSE)
![Node 24+](https://img.shields.io/badge/node-24%2B-green)
![macOS](https://img.shields.io/badge/macOS-supported-blue)

[Install](#install) · [Use](#use) · [Exit codes](#exit-codes) · [Contributing](CONTRIBUTING.md) · [Support](#support)

When several coding agents, CI runners and you share one Mac, they all reach for the same iOS Simulator, Android
emulator or Metro port. `dibs` keeps one registry of who holds what. An owner takes a resource, uses it and gives it
back. Nobody else gets it meanwhile, and nobody waits in a hidden queue.

## Features

- **Exclusive leases in one SQLite file.** One registry (`leases.db`), no daemon, no background process.
- **All or none.** `dibs take a b port` takes every resource or none of them.
- **No waiting.** A busy resource fails at once with the holder named, so an agent can pick another device.
- **Refuses a device someone booted without a lease.** A simulator or emulator that runs without a lease is not handed out.
- **Free ports.** `port` returns the first port of your range that no lease and no listening process holds.
- **Owners that clean up after themselves.** A lease of a worktree ends when its folder is gone.
- **Pools.** `dibs run --pool native-build -- <command>` limits heavy commands to a number of slots and waits for one.
- **JSON out.** Every command prints JSON, with a stable exit code per failure.

## Requirements

- macOS with Node.js 24 or later. The registry uses the built-in `node:sqlite`, so there is no native dependency.
- Xcode command line tools for iOS Simulators, Android platform tools for emulators. The tool calls `xcrun simctl`,
  `adb` and `lsof` only to read state.

## Install

```sh
brew install alexxbo/tap/dibs
```

Or from a release tarball:

```sh
npm install -g https://github.com/alexxbo/dibs/releases/download/v<version>/dibs-cli-<version>.tgz
```

The npm name `dibs` belongs to another package; this one is `dibs-cli`. Both install the command `dibs` and the older
name `machine` as an alias, which stays until the projects that called `machine` have moved to `dibs`.

Then list the resources you want to share. The command keeps an inventory you already have:

```sh
mkdir -p ~/.machine
[ -e ~/.machine/inventory.yaml ] || curl -fsSL https://raw.githubusercontent.com/alexxbo/dibs/main/inventory.example.yaml -o ~/.machine/inventory.yaml   # then edit
```

`disk:` is required in the inventory. Only the devices and pools you list exist. See
[`inventory.example.yaml`](inventory.example.yaml).

## Use

```sh
dibs take ios-sim port --run 123456       # a CI run takes a simulator and a free port
dibs give --run 123456                    # give back everything of the run
dibs take 'pixel|pixel-2' --run 123456    # the first free of the two
dibs take ios-sim --note "manual test"    # you, by hand
dibs give --force ios-sim                 # you, after a lease of an unknown owner got stuck
dibs list                                 # leases and pool holders
dibs devices                              # inventory devices, each with its lease or null
dibs run --pool native-build --timeout 1200 -- xcodebuild ...   # waits for a slot, then runs
dibs disk                                 # free GB against the inventory thresholds
```

Owners: `--run <id>`, `--checkout <worktree path>` (the lease ends when the path is gone), or none, which means a
human. Registry and inventory live in `$DIBS_HOME`, else `$MACHINE_HOME`, else `~/.machine`.

Leases never wait. `dibs run` waits for a free pool slot up to `--timeout` seconds (default 1800) and exits with the
command's own code. A nested `dibs run` of a pool the process tree already holds runs at once. A slot of a dead holder
is freed.

### Exit codes

| Code | Meaning |
| ---- | ------- |
| 0 | Done |
| 1 | Usage error or other failure |
| 2 | Busy: another owner holds a resource |
| 3 | Not in the inventory, booted without a lease, or no free port |
| 4 | Not the owner of a lease |
| 5 | Pool timeout |

`dibs run` otherwise exits with the command's code, or 128 plus the signal number when a signal ended it.

### JSON shapes

Success prints JSON on stdout:

```json
{ "leases": [ { "resource": "ios-sim", "owner_type": "run", "owner_id": "123456", "note": null, "taken_at": "2026-01-01T10:00:00.000Z" } ] }
```

- `take` and `give` print `{ "leases": [...] }` with the leases taken or given. A port lease has `resource` `port:<number>`.
- `list` prints `{ "leases": [...], "pools": [ { "pool", "pid", "owner_type", "owner_id", "command", "started_at" } ] }`.
- `devices` prints `{ "devices": [ { "id", "platform", "type", "udid"?, "avd"?, "serial"?, "lease": <lease or null> } ] }`.
- `disk` prints `{ "path", "free_gb", "dispatch_min_gb", "run_min_gb", "dispatch_ok", "run_ok" }`.

A failure prints one JSON line on stderr: `{ "error": "busy", "message": "...", "detail": ... }`, where `error` is
`busy`, `unknown-resource`, `booted-without-lease`, `no-free-port`, `not-owner`, `pool-timeout` or `error`, and
`detail` depends on the error: the holder leases (a list) for `busy` on named resources and for `not-owner`; `{ resource }` for
`busy` on an `a|b` choice, `unknown-resource` on a resource name and `booted-without-lease`; `{ pool, holders }` for
`pool-timeout` and `{ pool }` for an unknown pool; absent otherwise.

## Use with agents

Coming soon: one global skill that tells an agent to take a device before it uses one and to give it back.

## Without the tool

Coming soon: how to work with the plain `xcrun simctl` and `emulator` commands when `dibs` is not installed.

## Build from source

```sh
npm install
npm test
npm run typecheck
npm run build    # compiles src to dist/cli.js
```

## Support

[![ko-fi](https://ko-fi.com/img/githubbutton_sm.svg)](https://ko-fi.com/O8E62CO6K8)

Donations support the developer. Questions and bugs: [open an issue](https://github.com/alexxbo/dibs/issues/new/choose).
Security problems: see [SECURITY.md](SECURITY.md).

## Licence

[MIT](LICENSE).
