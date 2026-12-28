# Commands, exit codes and JSON

[← dibs README](../README.md)

## Commands

`<id>` is a device name that `dibs devices` prints, and `<avd>` is the name of an emulator there.

```sh
dibs take ios:iphone                      # a free iPhone simulator, newest iOS runtime first
dibs take ios:iphone@27 android:phone     # an iPhone on iOS 27 and an Android phone, both or none
dibs take ios:iphone port                 # inside a git worktree: leased to that worktree
dibs take ios:iphone port port+4000       # Metro port and the Maestro port 4000 above it
dibs take ios:iphone --wait 120           # retry for two minutes while it is busy
dibs take ios:iphone port --run 123456    # a CI run takes a simulator and a free port
dibs give --run 123456                    # give back everything of the run
dibs take 'android:phone|ios:iphone'      # the first free of the two
dibs take ios:iphone --human --note "manual test"   # you, by hand
dibs give --force <id>                    # you, after a lease of an unknown owner got stuck
dibs adopt <id>                           # lease a simulator that someone booted without a lease
eval "$(dibs env --format sh)"            # DIBS_OWNER, DIBS_DEVICE_<ID>, DIBS_PORT ...; unsets old ones
dibs env                                  # the same as JSON
dibs take ios:iphone --boot               # lease a simulator and boot it; give shuts it down again
dibs take android:phone --boot --headless # an emulator without a window
dibs save <avd>                           # save the state of an emulator you hold and booted with dibs
dibs take <avd> --boot --headless --saved      # start it from that state; later changes are discarded
dibs give --keep-booted                   # give back, leave what dibs booted running
dibs reap                                 # shut down what dibs booted and nobody held for limits.idle_minutes
dibs prune                                # drop the leases of dead owners now (take, list and doctor do it too)
dibs run --take ios:iphone --boot -- npm run e2e   # leases and boots for the command, ends them after it
dibs doctor                               # sweep dead owners, flag old leases and pool slots, unleased devices, unavailable simulators, unusable runtime images, an old agent skill; --fix frees old run leases and old pool slots whose process it cannot tell
dibs doctor --delete-unavailable --delete-stale-runtimes   # delete what doctor flagged (each flag deletes one kind)
dibs list                                 # leases and pool holders
dibs devices                              # discovered devices with class, boot state, serial and lease
dibs run --pool native-build --timeout 1200 -- xcodebuild ...   # waits for a slot of a pool from inventory.yaml
dibs disk                                 # free GB against the inventory thresholds
dibs skill install --dry-run              # what writing the agent skill would do; without --dry-run it writes it
dibs skill remove                         # delete the agent skill; --dry-run works here too
dibs update                               # install the newest dibs now; while leases are held, it waits for the last give
dibs update auto                          # install fixes by itself; notify (the default) only says that a newer dibs is out
dibs update off                           # never ask whether a newer dibs is out
```

## Exit codes

| Code | Meaning |
| ---- | ------- |
| 0 | Done |
| 1 | Usage error or other failure |
| 2 | Busy: another owner holds a resource, dibs is still shutting the device down, or other calls booted or shut it down each time this one looked |
| 3 | Not a known device or pool, or a class that matches no device |
| 4 | Not the owner of a lease |
| 5 | Pool timeout |
| 6 | Booted without a lease |
| 7 | No free port |
| 8 | A probe failed: `simctl`, `adb`, `emulator` or `lsof` is missing, failed, did not answer in 10 s or gave unreadable output. A `take --boot` or `run --boot` does not need the tool of a platform it takes no device of |
| 9 | `give` or `save` of an id that holds no lease, or `give` of a class or port word that matches no lease of yours; nothing was released or saved |
| 10 | `doctor` has findings |
| 11 | The registry stayed locked for 15 s; run the call again. After `take --boot` or `dibs run`, check `dibs list` first and give back what is still yours; the command of `dibs run` may have run already |
| 12 | `adopt` of a device that is not booted; `save` of an emulator that dibs did not start or that has not finished booting |
| 13 | `take --boot` or `dibs run`: the device did not boot, its lease ended while dibs booted or before the command started, or with `--saved` it could not be started from its saved state; nothing it started or leased is left, except a device whose lease it had lost by then, or what another call of the same owner uses |
| 14 | `take --boot` or `dibs run --take … --boot`: the boot would pass `limits.max_booted` or the memory budget |
| 15 | `save`: the emulator did not save its state |
| 129, 130, 131, 143 | SIGHUP, SIGINT, SIGQUIT or SIGTERM ended `take --boot` before the device was ready, or `dibs run --take` before its command started; what is left is as for 13 |

`dibs run` otherwise exits with the command's code, or 128 plus the signal number when a signal ended it.

## JSON shapes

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
- `env` prints `{ "owner", "devices": [ { "id", "platform", "type", "udid"?, "avd"?, "serial"?, "booted_serial"? } ], "ports": [ { "port", "derived_from" } ] }`, plus `"warnings"` when a platform of a lease could not be listed; with `--format sh` it prints `export` lines (`DIBS_OWNER`, `DIBS_DEVICE_*`, `DIBS_SERIAL_*`, `DIBS_PORT`, `DIBS_PORT_PLUS_*`, `DIBS_PORTS`), after one `unset` line for the `DIBS_DEVICE_*`, `DIBS_SERIAL_*`, `DIBS_PORT` and `DIBS_PORT_PLUS_*` variables of the caller that the owner no longer holds. Two held ids that differ only in case or punctuation would share a variable: neither is set, and `dibs` says so on stderr.
- `reap` prints `{ "shutdown": [ { "resource", "ok", "error"? } ] }`, with `resource` as in `give`.
- `doctor` prints `{ "swept": [...], "fixed": [...], "freed_slots"?: [<pool slot, as in list>], "deleted"?: [ { "kind", "id" } ], "findings": [ { "kind", "resource"?, "message", "detail"? } ] }` and exits 10 while there are findings. `deleted` is there when a delete flag had something to delete, and lists only what is gone: it is empty when every delete failed. The [finding kinds](#doctor-findings) are listed below.
- `prune` prints `{ "leases": [...] }` with the leases of dead owners it dropped.
- `skill install|remove` prints `{ "dry_run": <true with --dry-run, else false>, "skill": [ { "target", "action", "backup" } ] }`; `action` is `install`, `update`, `remove`, `unchanged` or `absent`, and `backup` is the moved folder or null.
- `update auto|notify|off` prints `{ "mode": "auto" }`, `{ "mode": "notify" }` or `{ "mode": "off" }`.
- `update` prints `{ "mode", "from", "to", "state" }`: the version that ran, the newest one and `updated`, `current` or `waiting`. With `waiting` it adds `"holders": { "leases": [...], "pools": [...] }`, as in `list`. All three states exit 0.
- `doctor` also prints `"update": { "mode", "current", "latest", "checked_at", "waiting" }`: the stored mode, the version that runs, the newest version that the last check read, when it did, and the downloaded version that waits for your leases. `latest`, `checked_at` and `waiting` are null when there is none, and `mode` is null when `update.json` cannot be read. It is not a finding.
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

## A newer dibs

Once a day dibs reads the version in the formula of its Homebrew tap,
`https://raw.githubusercontent.com/alexxbo/homebrew-tap/main/Formula/dibs.rb`. A separate process does it after a command has
answered, so no command waits. A request or an automatic install that fails, for example without a network or in a sandbox,
changes no answer, and dibs tries again after an hour.

When yours is older, a command that succeeds also prints two lines on stderr, after an empty line, once a day for each new
version:

```
dibs 0.4.3 is out, you have 0.4.2. To update dibs and its agent skill: dibs update
What changed: https://github.com/alexxbo/dibs/releases/tag/v0.4.3
```

It names the skill when the agent skill is installed. When the first or second number differs, the line also says that the
release changes how some commands behave.

Only a terminal gets the lines: none appear when stderr is a pipe or a file, or after a command that failed. stdout, the error
JSON and exit codes are the same with and without them.

`dibs update off` stops the request, the lines and the automatic install, and cancels a release that waits.
`dibs update notify` turns the lines on again. `DIBS_NO_UPDATE_CHECK=1` stops the request and the automatic install for one
call or shell, and cancels nothing: such a call still switches to a release that you asked for with `dibs update`, not to one
that waits because of `auto`. With `CI` set, and in a build from source, dibs never asks. The mode and the last check are in `update.json` in the [home folder](../SECURITY.md#scope).

## Updating

`dibs update` installs the newest release now, also one that changes how commands behave. It works for a Homebrew install and
for an npm install, and calls neither: dibs downloads the release tarball that the Homebrew formula names, checks it against
the formula's sha256, unpacks it, runs its `--version` and switches to it. `brew list` and `npm ls` keep the number that they
installed.

dibs switches only while there is no lease and no pool slot. Until then the answer says `waiting` and names the holders, and
the release is switched on by the dibs command after which none is left, such as the last `give`. A command in a sandbox that
[may write only the registry folder](agents.md#sandboxes) cannot switch: the next command outside it does.

`dibs update auto` installs by itself, from the daily check, when all of these hold:

- the release raises only the third number, such as 0.4.2 to 0.4.3;
- a day has passed since this Mac first saw it. A release that is replaced under the same version starts a new day;
- nobody holds a lease or a pool slot.

A release that changes commands waits for `dibs update`, and a terminal is told so.

After an update, dibs also updates the agent skill: each of the two skill folders whose files are exactly those that a release
or `dibs skill install` wrote there. A folder that you edited, a link and a folder that does not exist stay as they are, and
`dibs doctor` reports an old one. A folder that could not be written is tried again by later commands. The next command in a
terminal prints one notice:

```
dibs and its agent skill are now 0.4.3 (was 0.4.2).
What changed: https://github.com/alexxbo/dibs/releases/tag/v0.4.3
```

Downloaded releases are in `~/Library/Application Support/dibs`. The installed `dibs` runs the downloaded release while that
one is newer than itself and loads; else it runs itself, also after `brew upgrade` to a later version. To go back to the
installed version, run `dibs update notify` and delete that folder. A release from before this one does not look there. This
way back does not work after a release that upgraded the registry: an older dibs refuses the upgraded registry.

## doctor findings

| Kind | What it names |
| ---- | ------------- |
| `old-run-lease` | a run lease held for 24 hours or more; `doctor --fix` frees it |
| `old-human-lease` | a `--human` lease held for 24 hours or more |
| `old-checkout-lease` | a checkout lease held for 24 hours or more |
| `dead-run-lease` | a lease of a `dibs run` or `take --boot` that died without an answer |
| `old-pool-slot` | a pool slot held for 24 hours or more; `doctor --fix` frees one whose process start dibs did not record |
| `booted-without-lease` | a device that runs and that nobody holds |
| `probe-failed` | a tool that did not answer, so `doctor` could not check what needs it |
| `unavailable-simulator` | a simulator whose runtime is gone |
| `stale-runtime-volume` | a runtime disk image in state Unusable |
| `stale-skill` | an installed agent skill that differs from the shipped one, with `detail` `{ target }` |
