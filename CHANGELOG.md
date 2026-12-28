# Changelog

All notable changes to this project are documented here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and the project follows
[Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Added

- dibs says when a newer release is out. Once a day it reads the version in its Homebrew formula on GitHub, after a command has
  answered, and a command that succeeds in a terminal then prints it on stderr, once a day. stdout, the error
  JSON and exit codes do not change. `dibs update off` or `DIBS_NO_UPDATE_CHECK=1` stops the request and the line, `dibs update notify`
  brings them back, and CI and a build from source never ask. `dibs doctor` has a new `update` field, which is not a finding.
- dibs updates itself. `dibs update` installs the newest release now, and `dibs update auto` installs releases that raise only the
  third number, a day after this Mac first saw them. dibs downloads the release into `~/Library/Application Support/dibs`, checks it
  against the sha256 of the Homebrew formula and switches to it while no lease or pool slot is held; `brew list` keeps the installed
  number. It then updates the agent skill folders that nobody edited. The agent skill now tells agents never to run `dibs update`.
- The release workflow refuses a tag that raises only the third number when the release has *Changed* or *Removed* entries or a new
  `SCHEMA_VERSION`.

### Changed

- The README is shorter. The full reference is now in [`docs/`](https://github.com/alexxbo/dibs/tree/main/docs), one page per topic, and it
  adds what it did not say: `dibs env` exits 8 in the Claude Code sandbox, `dibs run --take --boot` can exit 14, an unknown pool exits 3,
  a missing `emulator` exits 8, all `doctor` finding kinds, `DIBS_OWNER` and the other programs that dibs runs. The installed package now carries `docs/` too.
- `dibs --help` names the unknown pool under exit 3 and the missing `emulator` under exit 8. `SECURITY.md` lists `sandbox-exec` among the programs
  dibs runs to read state. The README and `docs/agents.md` say that the command given to `dibs run` runs outside the Claude Code sandbox
  when `dibs *` is excluded.

### Fixed

- `dibs env` and `dibs run` name a cabled Android phone that you hold and that `devices:` lists by its serial as the id, without a `serial`
  field, also when you took it by a tag or before you changed its id to the serial. Before, `dibs env` did not list the phone in these
  two cases, and neither `dibs env --format sh` nor the command of a `dibs run` that took something else had a `DIBS_DEVICE_` variable for it.
- `dibs give` and the end of a `dibs run` no longer shut down a device that no dibs call has started. When your own `take --boot` or
  `run --take --boot` got SIGKILL, or still waited for another device, before it had started a device, a device that someone then started by
  hand was shut down when you gave your leases back. It now stays on, also after you renamed its id in `inventory.yaml` and took or adopted
  it again. The `shutdown` list in the JSON of `give` no longer names a device whose boot was planned and never started: before, it had an
  entry for that device whether it ran or not.
- The agent skill now says what to do in a sandbox and on exit codes 3, 5, 7, 8, 9 and 10, and shows `dibs run --take`. It no
  longer tells an agent that `--saved` exits 2 only for its own runs, or that the launch commands work without `dibs`.
  The Expo and React Native recipe moved to `expo.md` in the skill folder. Run `dibs skill install` to get the new skill.
- The agent skill no longer sends an agent to a device without a lease while Homebrew upgrades `dibs`, which removes the command for some
  seconds. When the shell finds no `dibs`, the agent now looks for the registry (`leases.db`). If it is there, the agent waits and tries
  again, and stops without a device if the command stays missing. It uses a device without a lease only where there is no registry. The project
  script in `docs/agents.md` now stops in the same case. Run `dibs skill install` to get the new skill.
- The `dibs-guard` hook for Claude Code (0.2.1) also refuses a boot, shutdown or erase by hand while Homebrew upgrades `dibs`. Before, it let
  every command through while the `dibs` command was missing. It is now silent only on a Mac that has no registry (`leases.db`) either. After you
  uninstall `dibs`, delete that file to end the refusals; the message names it. Run `claude plugin marketplace update dibs` and then
  `claude plugin update dibs-guard@dibs` to get it.

## [0.4.2] - 2026-12-28

### Fixed

- When an id that another owner holds moves in `inventory.yaml` to a device you hold, `dibs give` of that id gives back your lease, as `save`
  and `take` of it already find it. The same holds for an `a|b` or a tag that reaches the device by that id. Before, `give` exited 4 (not yours), or
  9 for `a|b` and a tag. With `--force` and `--run`, `--checkout` or `--human` it gave back the lease of the other owner.
  dibs reads `inventory.yaml` for this, so a broken file now stops (exit 1) a `give` of another owner's lease name when you hold a device, and a
  `give` of an `a|b` with such a name in it.
- In a sandbox that hides the processes outside it, as the one of Claude Code 2.1.358 does, dibs no longer reads the empty answer of
  `lsof` as "no port in use". Before, `take port` could lease a port that a process outside the sandbox uses, and `take --boot` could
  start an emulator on such a port. Now every call that needs that answer acts as when `lsof` fails (see 0.4.1): a `take` of a port and a
  `take --boot` of an emulator exit 8 and lease nothing. The message says to run dibs outside the sandbox, and the README (*Sandboxes*)
  names the setting for Claude Code. Sandboxes that hide nothing, such as those of Codex and Gemini CLI, work as before.
- After a pin or a `devices:` id that another owner holds moves to a device that nobody holds, a `take`, `adopt` and `dibs run --take` of that device
  succeed. Before, they exited 2 for everyone but that owner, until it gave its lease back. The new lease is named by the udid, AVD name or
  serial of the device, because the id is still the name of the other lease, which stays on its own device. `dibs devices` now shows such a
  device as free, and `dibs save` of it by the owner of the other lease exits 9. A lease of dibs 0.3.0 or older has a device on record only if
  dibs booted it. While somebody else holds one that has none, a device with its name stays busy, and so does a device with a moved id, as before.
- After a pin or a `devices:` id that you hold moves to a device that runs and that dibs did not boot, a `take` or `dibs run --take` of that id
  exits 6, and a class, a tag or `a|b` passes the device over, as for any device someone else booted. Before, you got the device, although
  another person or agent could be using it. If you hold that device itself, you still get it. The message names it by its udid or AVD name,
  because the id is still the name of your lease of the first device. Your lease of dibs 0.3.0 or older that has no device on record still
  counts as one of the device that has its name now.
- If you rename the id of a device in `inventory.yaml`, or give it the id of another device, while your own `take --boot` still runs, and
  you then take the device again, it stays on when one of these calls fails or gets a signal while you still hold it, as with an unchanged
  id. Before, the call that failed shut the device down under the other lease, also an emulator that had started before the rename and did
  not boot in time.
- If you rename the id of a device in `inventory.yaml`, or give it the id of another device, before your own `take --boot` has started that
  device, and you take the device again without `--boot`, a device that someone starts by hand after the first call failed stays on when you
  give your leases back, as with an unchanged id. The same holds when that call fails because you gave the old id back. Before, `dibs give`
  shut it down, although dibs had not started it.
- After a pin or a `devices:` id that an owner holds moves to a device that runs and that nobody leased, `dibs doctor` reports that device as
  `booted-without-lease` and exits 10, as for any other device that runs without a lease. Before, it said nothing while that owner had its
  lease. The finding names the device by its udid or AVD name, because the id is still the name of the lease of the first device. While
  anybody holds a lease that has no device on record, `doctor` still says nothing about a device whose id has moved.
- After you rename a pin or a `devices:` id of a device you hold, a `take` or `dibs run --take` of a class, a tag or `a|b` gives you that device
  first, as the README says for your own lease. Before, it could give you another device that came earlier in the list, such as one dibs had
  booted and nobody held, and you then held two. The same holds when the old id has moved to another device, which until now could come first.
- When a `take --boot` ends before it restarts an emulator, for example by SIGKILL, and another owner then gets the emulator by an `adopt` or a
  `take` without `--boot`, a later `take --boot` of that owner waits until the emulator has booted, or exits 13. Before, it could exit 0 with
  an emulator that had not finished booting.
- After you change the `devices:` id of a cabled Android phone to its serial, without a `serial` field, while someone holds the phone, a `take`
  or `dibs run --take` by another owner exits 2, whether the phone is plugged in or not. Before, the other owner got the phone too, and only a
  `take` of a tag found it busy, while adb listed it. The holder can still take the phone after a pin that another owner holds has moved to it.
- After a `devices:` id that you hold moves to the emulator whose AVD name is that same id, `take --boot` and `run --boot` of it restart an
  emulator that its last holder left running, as with any other moved id. Before, you got it as it ran, with the apps of that holder still open.
  `--saved` was busy (exit 2) while another call of yours used the emulator that had the id before. And when the last holder's `take --boot` had
  ended before its own restart, your `take --boot` after a `take` without `--boot` ended the emulator under you. Your lease of dibs
  0.3.0 or older that has no device on record still counts as one of the emulator that has its name now. An emulator that you took by its AVD
  name with dibs 0.2.2 or older now also stays on when another id of yours moves to it and you take that id with `--boot`.

## [0.4.1] - 2026-12-28

Version 0.4.0 was tagged but never published, so its changes are listed here too.

### Added

- `dibs doctor` flags the lease of a `dibs run` or `take --boot` that was killed before it could give the lease back
  (`dead-run-lease`), and a checkout lease older than 24 h (`old-checkout-lease`). `doctor` exits 10 while it flags one.
  `--fix` drops neither, because the device can still be in use.
- `dibs --version`. A build from source says `0.0.0-dev`; a release says its tag.
- `dibs doctor` reports `stale-skill`, and exits 10, when an installed agent skill differs from the one dibs ships, as
  after an upgrade. `dibs skill install` refreshes it.
- `brew install` and `brew upgrade` say to run `dibs skill install`, because Homebrew does not update the agent skill in your
  home folder.

### Fixed

- An unknown command prints one JSON line on stderr, as every other failure does, and no longer creates the registry. Before, it
  printed the whole usage text.
- `dibs --help` and the README say that `dibs run` takes `--wait` and `--note`, and the README describes the line
  `{ "pool", "waited_ms" }` that a `dibs run --pool` prints on stderr after a wait and that is not an error.
- A `take --boot` or `run --boot` whose lease ends while the device boots, by a `give` or because its owner is gone, now exits 13. Before,
  it exited 0 and printed a lease that you did not hold, and `run` started its command without its device variables. A plain `give`
  during a boot no longer leaves the device running with nothing to shut it down.
- When one delete of `doctor --delete-unavailable` or `--delete-stale-runtimes` fails, `doctor` tries the others too. `deleted` lists what is
  gone (an empty list when every delete failed), and each simulator or runtime image that is left is a finding with its id and the error.
  Before, `doctor` stopped at the first failure and said neither what it had deleted nor what was left.
- The log of an emulator in the registry folder no longer grows with every start. Each start writes a new `emulator-<avd>.log`, and the log
  of the start before it is kept as `emulator-<avd>.log.1`.
- One `adb devices` answer that leaves out a running emulator no longer makes dibs forget that it booted it. Before, the emulator then ran
  until someone shut it down by hand, and each take of it exited 6. dibs also keeps the record of a leased device that a probe does not
  list.
- A `give`, the end of `dibs run` or a failed `take --boot` that is killed or finds the registry locked part way no longer leaves a device
  that nothing shuts down. A device already left like that starts its idle time at the next `take`, `give`, `doctor` or `reap`.
- SIGQUIT (`Ctrl-\`) to `dibs run` now reaches its command, and dibs gives back its leases and slot when the command ends. During a
  `take --boot` or `run --boot` it stops the call as SIGINT does, with exit 131. Before, it ended dibs alone: the command ran on, and
  its leases stayed.
- A pool slot whose holder has ended is freed also when another program has its process id by now. Before, a full pool then stayed full
  until that program ended, and no dibs command could free the slot.
- `dibs doctor` flags a pool slot that is held for 24 hours or more (`old-pool-slot`, exit 10). `doctor --fix` frees one only when dibs does not
  know when its process started, as for a slot of 0.3.0 or older, and lists it under `freed_slots`.
- When `adb` or `simctl` does not answer, the idle devices of the other platform are still shut down.
- `list`, `devices`, `prune`, `adopt` and `doctor` no longer drop the lease of a dibs that was killed while it shut a device down. Before, the
  device looked free, and `adopt` leased one that was still going down. `adopt` now exits 2 (busy) there, not 0 or 12, until the next
  `take`, `give`, `doctor` or `reap` has ended the device and the lease. These four now also wait for an emulator that `adb` no longer
  lists while its console port is still in use. Before, they freed it, and `take --boot` could answer with an emulator that was ending.
- `take --boot` and `run --boot` no longer exit 8 when the tool of the other platform is broken or does not answer, such as `adb` for a
  simulator. That tool only counts running devices for the cap. dibs then counts the devices of that platform that it booted itself,
  and says so: `take` in a new list `warnings`, `run` on stderr, a refused boot in the message of exit 14.
- Slow tools no longer make other dibs calls exit 11. dibs no longer runs `ps`, `simctl`, `lsof` or `adb` while it holds the registry lock,
  except to end an emulator that `take --boot` restarts, for at most 2 s, and one `ps` answers for all process owners. Before, each
  process owner took a `ps` of up to 5 s under the lock.
- A take or an adopt of a device that other calls boot or shut down each time it looks now exits 2 after 20 looks, and `--wait` retries it.
- Two cabled Android devices that report one serial no longer fail every call that reads both platforms. `dibs devices` lists
  the serial once and warns.
- A Mac whose name ends in a number in brackets is no longer listed as a cabled iOS device.
- An emulator whose folder is not named `<AVD>.avd` now has its class, so `android:phone` and `android:tablet` can pick it.
- `take --boot --saved` starts an emulator whose `<AVD>.ini` names a folder that is gone, from the state in the folder beside
  it. Before, it exited 13 with `no saved state`.
- `dibs devices` gives a listed device that discovery does not find `class` null, its id as `name` and `state` `unknown`.
  Before, these fields were absent.
- The README says that `adb` must be on `PATH`, and the `devices:` block of `inventory.example.yaml` no longer lists the
  excluded simulator.
- A pre-release tag, or a tag of an older version, no longer replaces the version that `brew install` and `brew upgrade` give.
- A release publishes the Homebrew formula only after it installs and passes its test and audit. When Homebrew does not get a
  version, the release notes say so.
- A release tag that is not `vX.Y.Z` or `vX.Y.Z-suffix`, or whose commit is not on `main`, publishes nothing.
- A lease of a checkout stays when dibs may not look at its folder (permission denied), and when its volume is not mounted, under
  `/Volumes` or in another place. Before, the next `take`, `list` or `doctor` of anyone dropped it, although the checkout was still there.
- Outside git, when a `dibs run` is killed with SIGKILL after the script that started it has ended, its lease now stays while its
  command still runs. Before, the next call dropped it and another owner could take the device under the command.
- A record in `leases.db` of a booted device with the key `all` or `booted` is ignored. Before, dibs could run
  `xcrun simctl shutdown all` for it.
- `dibs give` takes every name that `take` accepts: the udid, AVD name or serial of a device with a pinned or listed id, and
  the serial of a running emulator. Before, it exited 9.
- `dibs give` also takes a class, `tag:<name>`, `a|b`, `port` and `port+N`, and gives back your own lease that matches. When more of your
  leases match than you named, it exits 1, names them and gives nothing back. Before, it exited 9.
- `eval "$(dibs env --format sh)"` now unsets the `DIBS_DEVICE_*`, `DIBS_SERIAL_*`, `DIBS_PORT` and `DIBS_PORT_PLUS_*`
  variables of leases that you gave back.
- The command of a `dibs run --take` no longer inherits such variables, and also gets those of the devices its owner holds
  on the other platform, and of a device that its owner took in another shell while the run waited or booted.
- A `dibs run` without `--boot` whose lease ends before its command starts exits 13, as with `--boot`. Before, it started the
  command without the variables of that device.
- A `dibs run --take` without `--boot` that gets SIGTERM, SIGINT, SIGHUP or SIGQUIT before its command starts gives back what it leased and
  exits 143, 130, 129 or 131, as with `--boot`. Before, a signal right after the take could leave the lease. A program that started dibs
  sees that exit code where it saw a death by signal.
- Two held ids that differ only in case or punctuation get no `DIBS_DEVICE_` variable, and dibs says so on stderr. Before,
  they shared one, so a script could use the wrong device. The message says what to do: pin one that has no pin yet
  under another id or, when both are pins or are ids of a `devices:` list, give one back and rename its id once `dibs list` shows no
  lease of it.
- With a `devices:` list, `exclude`, `pin` and `tag` now apply to every call, not only to a class or tag selector. A pin of a
  listed device is a second name of it and its lease keeps the listed id, so it can no longer be leased twice, `exclude` also
  stops a take by id, and `env` lists the device. A lease that an earlier version stored under the pin is still found. A class
  take of such a device now answers with the listed id. With or without a list, `exclude` and `tag` also take a pinned id.
- A simulator udid in lower case in `exclude`, `pin`, `tag` or `devices` of `inventory.yaml` now names the simulator that `simctl`
  reports in upper case, and so does one given to `take`, `give` or `adopt`. The same applies to a cabled iPhone or iPad whose udid has a
  dash. Before, a lower-case `exclude` excluded nothing, and a simulator listed in lower case was handed out while someone else ran it:
  that take now exits 6. `dibs devices` and `dibs env` print the udid of a listed device as `simctl` does. Two pins of one udid
  in different case are refused, and so is a pin named as the udid of another device in different case.
- A `take --wait` or a waiting `dibs run` no longer leases a device that another owner took under a new name during the wait. When a
  pin or a `devices:` id was renamed in `inventory.yaml` in that time, the call did not see the lease under the new name, so two owners
  got one device. A `take` or `adopt` under the new name is now also busy while another owner holds the device under the old one.
  When you move a pin to another device and take it again without a `give`, your lease now keeps both devices from other owners until you
  give it back.
- After you move a pin or a `devices:` id to another device, a `take`, an `adopt` or a `dibs run --take` of it is now busy (exit 2) while another
  owner holds that device under a lease of dibs 0.3.0 or older that has its udid, AVD name or serial as its name. Before, it answered with your
  own lease of the moved id, and two owners used one device.
- After a pin or a `devices:` id that another owner holds moves to a device you hold, your own `take`, `adopt` and `dibs run --take` of that device
  succeed. Before, they exited 2 and named the other owner, until it gave its lease back. When your lease has an old id of the device as its
  name, you are answered with a second lease, named by the udid, AVD name or serial, because the old id can be that of another device by now.
  dibs shuts the device down only after you give both back.
- A device that you hold under two ids, because you renamed its pin or `devices:` id in `inventory.yaml` and took it again, now keeps running
  until you give both back. Before, a `give` of the new id or the end of a `dibs run --take` of it shut the device down, and after
  `--keep-booted` the next `reap`, `take`, `give` or `doctor` past `limits.idle_minutes` did, although you still held the device under the
  old id.
- After you move a pin or a `devices:` id to another device in `inventory.yaml`, `dibs give` and the end of a `dibs run` shut down the device
  that was leased. Before, they could shut down the device that had the id earlier and leave the leased one running. When you took the
  moved id again without a `give`, one lease holds both devices and its `give` now shuts down both, not only the first. `reap` now also ends an
  idle device while somebody holds another device under its old id. In these two cases `shutdown` names a device by its udid or AVD name.
- `dibs env`, and the variables that `dibs run` sets, name only devices that the owner holds after a pin or a `devices:` id moved to
  another device in `inventory.yaml`. Before, they named the device that has the id now, also when another owner held it, and
  `DIBS_SERIAL_*` could be the serial of a different emulator than `DIBS_DEVICE_*`. A held device is now named by the id it has now, so
  after a rename its variable has the new name. A lease that an older dibs took has no device on record, so its id still tells the device,
  unless the lease of another owner tells it more surely: by its record, or by the udid, AVD name, serial or listed id of that device. When
  both leases have only an id that moved, dibs cannot tell: give such leases back before you change the file.
- After you rename the pin or `devices:` id of an emulator you hold in `inventory.yaml`, a `take --boot` or `run --boot` of the new id leaves the
  emulator running, or waits for it while it still boots. Before, dibs ended it and started it again when it had booted it within
  `limits.boot_timeout_sec`, and your open app was gone. With `--saved`, such a call is now busy while another run or boot of yours uses the
  emulator; before, it restored the saved state under that run. A `take` of the new id without `--boot` no longer cancels a restart that
  another call of yours is making. When overlapping calls use the old and the new id and all of them fail, the last one now also shuts down a
  simulator that the first one booted; before, it ran on until `limits.idle_minutes` had passed.
- After you rename the pin or `devices:` id of a device you hold in `inventory.yaml`, a `take` or `dibs run --take` of the new id also succeeds when
  the device runs and dibs did not boot it, such as a device you adopted. Before, it exited 6 as if someone else might be using the device, and
  a class, a tag or `a|b` passed the device over.
- When a pin or `devices:` id that you hold moves to an emulator that another owner left running, a `take --boot` or `run --boot` of it now
  ends that emulator and starts it again if dibs booted it within `limits.boot_timeout_sec`, as for any emulator its last holder left.
  Before, you got it with the apps of that owner still open. With `--saved`, such a call is no longer busy because a run of yours uses the
  emulator that the id named before.
- `dibs devices` prints a new field, `alias`, for a listed device with a pin, and its `id` is now the listed id, not the pin.
- After a pin or a `devices:` id is renamed in `inventory.yaml` while its device is leased, `dibs devices` shows that lease on the device, and
  `dibs doctor` no longer says that the device is booted without a lease. `dibs give` finds the lease by the new id, the udid, AVD name
  or serial, or a class, and `dibs save` by the new id. Before, `devices` showed the device as free, `save` exited 9, and so did `give`
  unless dibs had booted the device. When a pin or a `devices:` id moved to a device that another owner holds, `devices` now shows that owner
  and `save` goes by its lease, also when dibs 0.3.0 or older took that lease under the udid, AVD name or serial of the device.
- After a pin moved to another device, `dibs give` of one of the two devices no longer gives back the lease of the other one, which with
  `--force` could be the lease of another owner. When one lease holds both devices, a `give` of only one of them exits 1 and names the lease:
  give it back by its own name.
- A `take --boot` or `run --boot` whose device was given back while it booted, and then leased by another owner under a new name, no longer
  shuts that device down when it fails.
- `run --pool constructor` no longer passes for a pool that `inventory.yaml` does not name, and `dibs devices` no longer
  prints `"tags": [null]` for a device named like a built-in property, such as an emulator called `constructor`.
- `inventory.yaml`: **a file that loaded before may now be refused**, with exit 1 and a message that names the fault. Until you fix
  it, the commands that read the file fail. dibs now refuses: an unknown key (the message names the nearest known one, so a
  misspelt `exclude` no longer excludes nothing); a top-level list; a udid, AVD name or serial that two `devices:` entries share;
  two pins of one device; a `serial` or `runtime` that is not text (quote numbers) and device
  `tags` that are not a list of names; one name on two devices; a udid that is not hex digits and dashes; an AVD name outside letters, digits,
  `_ . -`; the `simctl` words `all` and `booted` as a udid or AVD name (`udid: all` shut every simulator down); and numbers out of
  range (disk thresholds below 0, `max_booted` over 100, `memory_budget_gb` over 10000, `cost_gb` over 1000, `idle_minutes` over
  525600, `boot_timeout_sec` over 86400).
- `take port port port+1` answers with three different ports. One port was the answer twice, and `env` had no `DIBS_PORT_PLUS_1`.
- `take port port+N` by an owner that already holds a port no longer answers with a number above 65535, or with a port the owner
  holds for something else: it exits 7 (`no-free-port`), names the port and leases nothing.
- `dibs give port:19000` also gives back the ports taken with `port+N` above it, and so do the end of a `dibs run` and
  `doctor --fix`. They stayed leased, the next take of the pair added a second one, and `env` named `DIBS_PORT_PLUS_N` twice.
- `take port port+N` answers with the pair you already hold, also after you took a lower port that became free later. Before, it added
  a second pair above the lower port, and `env` named the lower port `DIBS_PORT` and printed `DIBS_PORT_PLUS_N` twice, so a script paired
  two ports that do not belong together. `DIBS_PORT` is now the port that has the `port+N` above it, and the lowest port when none has.
  A later `port+N` with another number counts from that same port, so it is now busy when somebody else holds the port N above it; before,
  it could answer with a port above your lower one.
  If you still hold two such pairs from an earlier version, `env` prints `DIBS_PORT_PLUS_N` only for the port in `DIBS_PORT`.
- `dibs take ios:iphone ios:iphone@27` with one iOS 27 and one iOS 26 simulator free leases both, as the other order did. The first
  selector took the iOS 27 simulator and the call was busy, also with `--wait`. The same holds for any classes, tags and `a|b`
  that overlap.
- In a git submodule dibs acts for the checkout around it. `give` there exited 0 and gave nothing back, `env` was empty, and `take` was
  busy against your own lease. Agents in two submodules of one checkout are now one owner, so they need a `--run <id>` each. A separate
  repository inside the checkout stays an owner of its own. A lease an earlier version took in a submodule goes back with
  `dibs give --checkout <path of the submodule>`.
- `--checkout` with a path in another letter case names the same owner, under the name the folder has on disk. `take` with one
  spelling and `give` with the other exited 4. A lease an earlier version stored under another spelling is no longer yours:
  `dibs give <resource> --force` frees it.
- `npm install` from the git repository builds and installs the `dibs` command; before, it reported success and installed
  none. A global install needs `--install-links`, and stops with that advice without it: npm would leave a link to a
  temporary folder that it deletes. npm 12 and later also need `--allow-git=all` for git and `--allow-remote=all` for the
  release tarball URL.
- On a Node.js older than 24, dibs says that it needs Node.js 24 and exits 1. Before, it failed with an error of Node
  itself. Node.js 22, on which most commands happened to work, is now refused too.
- A new dibs home folder is created for your account only (0700), with `leases.db` and the emulator logs 0600. An existing
  folder keeps its mode: `chmod -R go= ~/.machine` closes it.
- `SECURITY.md` states the trust model: every caller of one registry can name any owner.
- A slow `simctl`, `adb` or `lsof` no longer makes other calls exit 11: `take`, `adopt` and `doctor` ask them before they lock the
  registry. `take --wait` retries a registry that stayed locked, and `give` and the end of `dibs run` try it once more.
- A broken or hung `adb` no longer fails a call that only needs iOS devices, such as `take <udid>`, `adopt`, `env` and `devices`,
  and a broken `simctl` no longer fails one that only needs Android. `devices` and `env` name the platform they could not list:
  `env` adds a `warnings` list to its JSON, and `env --format sh` and `run --take` print it on stderr. `doctor` still checks the platform that
  answers.
- When `lsof` fails, dibs no longer reads that as "no port in use". Before, it could lease a port that another process uses, or start an
  emulator again while the old one still held its console port. `lsof` fails like that in a sandbox that denies it the list of processes.
  Now dibs acts as for any other tool that fails. A `take` of a port, a `take --boot` or `run --boot` that needs a console port, and a
  `take` of an emulator that dibs booted and `adb` does not list exit 8 and lease nothing. A `give` that shuts down an emulator still gives
  the lease back, but waits up to a minute to see the port free and then exits 8; before, it exited 0. The end of `dibs run` waits as long
  and keeps the exit code of its command. Until `lsof` works again, a later `take` or `reap` tries that shutdown once more, which can take
  up to two minutes.
- A tool that ignores SIGTERM is now ended at its time limit, and a `simctl` answer over 1 MiB is no longer reported as a timeout.
- The first call after an upgrade exits 11, not 1 with a SQLite error, when the registry stays locked.
- Outside git, a loaded Mac whose `ps` takes more than 5 seconds no longer refuses the call: the owner lookup waits up to 30 seconds.
- The agent skill and the README say what to do on exit 11. Run `dibs skill install` again after the upgrade to get the new skill.
- Outside git, a `dibs run --take` keeps its leases until its command ends, also when the script that started it has ended, and also
  while it still waits or boots. In 0.3.0 the leases ended with the script, and another owner could get the device while the command
  used it. The script's other leases still end with the script. A `dibs run --take` whose script ended before dibs could read it now
  owns its leases itself. A `take --boot` whose script ends during the boot keeps its leases until it has answered.
- Outside git, `dibs env`, `take`, `give`, `save`, `adopt` and `run` without an owner flag, called by the command of a `dibs run --take`,
  now have the owner of that run, as inside a git worktree: they see its leases. Before, `env` was empty, `take` of the run's own
  device was busy, and `give` gave back nothing. **What such a command takes itself now stays leased until both the run and
  the script that started it have ended**, not only until the shell in the command ends, and a bare `give` there gives back everything
  the run's owner holds. A run with `--human` does not pass its owner on.
- For contributors: `npm run test:real` no longer boots and shuts down a simulator or emulator that somebody else holds. It now
  uses your own dibs registry, so it leases each device before it boots it, keeps the limits of your `inventory.yaml`, and skips a
  device that dibs refuses.
- The Claude Code hook now refuses a boot by hand in loops and conditions, in `{ }`, after `!` or a single `&`, behind
  `timeout`, `xargs`, `arch` and similar wrappers, in a `bash -c` or `sh -c` string, and as `simctl bootstatus -b`.
- When a `take --boot` of a device you already hold fails and the shutdown after it fails too, the next `take`, `give`, `doctor` or `reap`
  tries the shutdown again, and your lease stays. Before, these calls skipped the device, and your next `take --boot` exited 0 with a
  device whose boot had failed. While the shutdown goes on failing, `take --boot` now waits until the device has booted, or exits 13.
- `take --boot` no longer exits 0 with a device whose boot no `dibs` call has seen finish. That happened when a `take --boot` was killed
  during the boot, or when you got the device by a `take` or an `adopt` before the boot failed, and `limits.boot_timeout_sec` had passed since
  the boot began. Now `take --boot` waits until the device has booted. When that takes longer than `limits.boot_timeout_sec`, it exits 13 and
  shuts the device down, unless another call of yours uses it, and the next `take --boot` boots it again.

### Changed

- **A command now refuses a flag that it does not use, with exit 1.** Before, it ignored the flag: `dibs take --timeout 30` did not
  wait (the wait of a take is `--wait`), and `dibs list --run x` listed the leases of everybody. A flag other than `--take` given
  twice with a value is refused too; before, the last value won. `--wait` and `--timeout` take only a plain number such as `30` or
  `0.5`; before, an empty `--wait` was 0. If a script of yours now exits 1, the message names the flag to remove.
- **`dibs env`, `reap`, `list`, `devices`, `doctor`, `prune` and `disk` refuse a word that they do not read, with exit 1.** Before, they
  ignored it: `dibs disk /tmp` answered for your home folder (the folder goes in `--path`), and `dibs prune phone` dropped the leases of all
  dead owners.
- **`dibs run` refuses a flag that would do nothing, with exit 1**: `--timeout` without `--pool`, and `--wait`, `--note`, `--boot` or
  `--keep-booted` without `--take`. Before, it ignored the flag: `dibs run --pool build --wait 30` waited for its slot up to 30 minutes,
  not 30 seconds, and `dibs run --take port --timeout 30` did not end its command after 30 seconds. Remove the flag, or use
  `--timeout` for the wait of a pool.
- `dibs take` with nothing to take or with one device named twice, and `dibs give --force` without a resource, exit 1, as other usage
  errors do. Before, they exited 3, the code for an unknown device.
- **Calls that dibs accepted before now exit 1**, because they could succeed under an owner the caller did not mean:
  - `--run` or `--checkout` with an empty value. It counted as no flag, so `give --run ""` gave back the leases of the whole worktree.
  - `take`, `adopt`, `save` or `run` with a `--checkout` path that does not exist. The next call of anyone dropped the lease.
    `give` and `env` still accept a removed worktree.
  - Outside git, a call whose parent process has already ended, such as one a script started in the background. The lease
    was owned by launchd, never ended and was shared by every such call. A launchd job that runs `dibs take` directly outside git now needs
    `--run`; `dibs run` does not (see *Fixed*).
  - A call in a folder where git fails for another reason than not finding a repository: git refuses it (`safe.directory`),
    is not on `PATH`, does not answer in 30 s, or the folder is inside `.git` or a bare repository (also a project folder
    whose `.git` points at one). dibs silently used the calling process as owner.
    The error names the cause; `--run` and `--checkout` work without git.
  - A `dibs run --pool` without `--take` holds no lease and is not stopped by the last two.
- The project script in the README takes, reads and gives back under one `--run` id, so it also gets its simulator id
  outside git. The README and the agent skill say that there a `dibs` call inside `$(...)` needs `--run`.
- The release tarball carries its `yaml` dependency, so its checksum covers all the code that runs and an install fetches
  nothing else.
- The command is now `dist/bin.js` in the installed package (was `dist/cli.js`).
- The agent skill and the README say that agents in one git worktree are one owner: they get the same device and port, and a
  bare `dibs give` is for the whole worktree. An agent that may share its worktree now passes its own `--run <id>`, and checks
  the list that `give` prints: from another folder or with another id it acts for that other owner, and the list is empty, with
  exit 0, when that owner holds nothing. Run `dibs skill install` again after the upgrade to get the new skill.
- The Claude Code hook now also refuses `simctl shutdown`, `erase` and `delete`, and `adb emu kill`, also for your own
  device. Run `claude plugin marketplace update dibs` and `claude plugin update dibs-guard@dibs` to get the new hook.
- The README says to nest different pools in one fixed order: two runs that nest them in opposite order wait for each other until
  a `--timeout` passes. It also says that a `dibs run` ended by SIGKILL leaves its command running and its leases held.
- The message of the Claude Code hook also asks for `--run <id>` in a shared worktree.
- The README starts with what dibs is, the problem it solves, who it is for, an example and the install steps, before the reference.
  The package and the Homebrew formula describe dibs in the same plain words.
- In the README, the text on shutdown, idle time and limits is back under *Booting, limits and idle shutdown*, and the simulators and
  runtimes that `doctor` flags have their own heading. Both stood under the saved states of an emulator.

## [0.3.0] - 2026-12-25

### Added

- `dibs save <emulator>` saves the state of an Android emulator you hold, and `take --boot --saved` or `run --boot --saved` starts
  an emulator from it. **`--saved` discards everything on the emulator since that save**; without the flag an emulator starts as before: from its
  quick-boot state `default_boot` when it has one that loads, and otherwise from its disk. A
  running emulator is ended first, on every `--saved` call; the call is busy (exit 2) while another `dibs run` or `take --boot` of
  the same owner uses the emulator. A missing state, or one that does not load, fails the call with exit 13, and no emulator is handed
  over. An emulator deletes a state that it cannot load. Each state takes a few GB of disk. A new exit code, 15 (`save-failed`), says
  that the emulator did not save.

### Fixed

- When you hold a device, pin it under a new name in `inventory.yaml` and take it again under that name, `dibs give` still shuts it
  down, and `dibs give --keep-booted` starts its idle time. Before, dibs left such a device running until someone took it and gave it
  back. `dibs env` also keeps the serial of such an emulator. Your lease keeps the name it was taken under, and the `booted` list of
  `dibs take --boot` now shows the device under that name too.
- When a `take --boot` or `run --boot` of several devices fails or gets a signal, the lease of an emulator that was ready by then goes
  back once that emulator has ended. The same holds for an emulator that another call of the same owner had started. Before, the lease
  went back a few seconds too early, and a take in that time could fail to start the emulator again.
- `dibs give`, `dibs reap` and the end of a `dibs run` keep the lease of an emulator until the emulator has ended, and answer then. That is
  one or two seconds later than before, and longer on a loaded Mac. The same holds for a `take`, `give` or `doctor` that first shuts down
  an idle emulator. Before, the lease went back while the emulator still ran, and on a loaded Mac the next `take --boot` could fail with
  exit 8. An emulator that dibs has not seen end within a minute now counts as a failed shutdown: `give` exits 8 and says what dibs
  still saw, and the next `take`, `give`, `doctor` or `reap` tries again.
- When the command of a `dibs run` ends, dibs no longer gives back a device or port that the same owner got in another shell with
  `take` or `adopt`, and no longer shuts that device down. It stays until you give it back with `dibs give`. A device that two
  `dibs run` calls share, or that a `take --boot` still waits for, stays until the last of them ends. Before, the second call
  exited 0, and its device and lease were gone when the command of the first `dibs run` ended. A `take` or `adopt` by the command
  itself still does not keep the device: it goes with the run.
- `dibs adopt` of a device that a `take --boot` or `run --boot` of the same owner has leased keeps the device when that call fails
  or gets a signal. If that call is already shutting the device down, `adopt` is busy (exit 2), as a take is. Before, `adopt` exited
  0, and its device and lease were gone soon after.
- `dibs --help` now says what an emulator that its last holder left running keeps when the next `take --boot` boots it again: with
  `--saved` the state that `dibs save` wrote, without it the quick-boot state `default_boot` when that loads, and otherwise
  everything on its disk. Before, it said that the saved data always stays. How dibs starts an emulator did not change.

## [0.2.2] - 2026-12-25

### Fixed

- When the registry stays locked for 15 seconds just after `dibs run --pool` started its command, dibs ends the command's process group, then gives the leases back and exits 11. Before, it gave the leases and the slot back while the command ran on, and did not exit until the command ended.
- When `dibs take --boot` or `dibs run --boot` fails, a device it leased that was already running starts its idle time again,
  so dibs shuts it down after `limits.idle_minutes`. Before, that device ran until someone took it and gave it back.
- When you adopt a device that dibs booted and give it back with `--keep-booted`, its idle time starts at that give, so dibs shuts it
  down after the whole `limits.idle_minutes`. Before, the idle time from before the adopt went on, and the next `take`, `give`, `doctor`
  or `reap` could shut the device down at once. The same holds for a device whose earlier shutdown failed and for one you pinned
  under another name after dibs booted it: a reap could shut that one down even while you held it.
- When `dibs doctor --fix` frees an old run lease of a device that dibs booted, the idle time of that device starts, so dibs shuts it
  down after `limits.idle_minutes`. Before, the device ran until someone took it and gave it back.
- `dibs take --boot` and `dibs run --take ... --boot` that get SIGTERM, SIGINT or SIGHUP while the device boots shut down what they
  started and give their leases back. Before, dibs died at once: the device stayed booted and leased, and with `--run <id>` it stayed
  busy until someone gave it back. The call now exits 143, 130 or 129 with the error `interrupted`, which a shell reports as before; a
  program that started dibs sees that exit code where it saw a death by signal.
- A take of a simulator or an emulator that `dibs give`, `dibs run` or `dibs reap` is still shutting down is busy (exit 2), so
  `take --wait` waits and then gets it. Before, it exited 6, as if someone else had booted the device. In that time `adopt` of the
  device exits 2, not 0, and a second `give` that names it exits 4, not 9.
- When `dibs give`, `dibs run` or `dibs reap` is killed while it shuts a device down, the next `take`, `run --take`, `give`, `doctor` or
  `reap` ends that device. Before, a device that ran on was no longer known to dibs, and a take of it exited 6.
- When you give a device back and take it again while your first `dibs take --boot` of it still runs, that first call no longer
  deletes your new lease or shuts the device down when it fails or gets a signal. Before, the second call exited 0 and printed a lease
  that was gone soon after, so another owner could take the device.
- The end of `dibs run` no longer gives back a device that its owner gave back and took again in another shell while the command ran.
  A device that the command itself gave back and took again is still given back and shut down with the run. To tell the two apart, dibs
  sets the variable `DIBS_RUNS` for the command and adds a table to the registry. The schema stays 4, so version 0.2.1 can go on using
  the same registry.
- A `dibs take --boot` that waits to restart an emulator exits 13 when a later call of the same owner took it again after a give, as it
  did when another owner had leased it. The later call restarts the emulator.
- After a `dibs take --boot` of several devices fails, the next `take --boot` of a device it had not started boots that device.
  Before, the next take of an emulator started nothing, waited for `limits.boot_timeout_sec` (default 300) and exited 13. The
  device also counted towards `limits.max_booted` for up to 10 minutes. The next take also starts the device when that call was
  killed or stopped by a signal.
- A second `take --boot` of the same owner that comes while the first one still boots another device starts its device at once and
  keeps it when the first call fails. Before, it waited for a boot that never started, and its lease was given back.
- When a `dibs take --boot` or `dibs run --boot` fails or gets a signal, it no longer shuts down a device or gives back a lease that
  another call of the same owner got or still waits for. Before, that second call exited 0, and its device and lease were gone soon
  after, so another owner could take the device. If all the calls fail, the last one shuts down what they started and gives back
  what they leased. dibs notes the calls in a new table of the registry. The schema stays 4, so version 0.2.1 can go on using the
  same registry.
- A take of a device that a failed `take --boot` of the same owner is still shutting down is busy (exit 2), so `take --wait` waits
  and then gets it. Before, it exited 0 with a device that was about to go.
- A `take --boot` whose emulator does not boot exits once that emulator has ended, which can take up to 10 seconds. Before, it
  exited while the emulator could still run for 16 seconds, and a take in that time could not start it again.
- A `take --boot` whose lease is gone, given back or leased by another owner, starts no more devices and exits 13. The next holder
  starts them itself; it no longer depends on that call. What the call had booted by then runs until the next take or
  `limits.idle_minutes`.
- `dibs run` gives its leases back, and a `take --boot` or `run --boot` that a signal stopped exits, only when the processes it
  ended are gone. Before, a process with some GB of memory could hold its port for tens of milliseconds after dibs had answered.
  Another user's process that dibs may not end now delays the answer, for up to 15 seconds after `dibs run`.

## [0.2.1] - 2026-12-24

Version 0.2.0 was tagged but never published, so its changes are listed here too.

### Added

- The agent skill shows how to launch an Expo or React Native app, Metro and Maestro on the leased device and ports. Run `dibs skill install` after the upgrade to get it.

### Removed

- The alias `machine` is gone: the command is `dibs`, with the same arguments and output. Scripts that still call `machine` must call `dibs`.

### Fixed

- When a `dibs take --boot` whose owner is gone fails, it leaves alone every device the next holder has leased since. Before, it shut
  down that holder's simulator, or cancelled its restart of an emulator, so that its `take --boot` exited 13 with "another call gave up
  on it".
- Such a call no longer restarts an emulator another owner has leased. It still starts the emulators that owner waits for, then exits 13.
- The Homebrew formula depends on `node@24`, not `node`. An install of dibs no longer pulls Node 26.
- `dibs run` ends its command within 10 seconds of a SIGTERM, also when the command ignores the signal: what is left of the process group gets SIGKILL, and the leases and the pool slot are free again. Before, `dibs run` waited for the command with no limit. This holds for the command of a nested `dibs run`, and a second SIGTERM no longer ends `dibs` before the group is gone.
- What a command leaves running when it ends now has 10 seconds to end on SIGTERM before SIGKILL, not 3. A nested `dibs run` has half the time of the run around it.
- `dibs take --boot` no longer hands over an emulator that dibs booted within `limits.boot_timeout_sec` (default 300) and
  its last holder left running, with that holder's apps still open and listed as `booted`. dibs ends it and boots it again.
  Data saved on the emulator's disk stays, as after every shutdown.
- A command that reads the running emulators while one of them is ending waits up to 5 seconds for it. Before, it exited 8 at
  once, because an ending emulator is still listed by adb but no longer answers with its name.

## [0.1.0] - 2026-12-23

### Added

- First public version, ported from a private tool: exclusive leases of simulators, emulators, devices and ports in one
  SQLite registry, all-or-none takes, pools of heavy-command slots and JSON output.
- The command `dibs`, with `machine` kept as an alias for projects that still call the old name. The npm package is `dibs-cli`.
- `$DIBS_HOME` chooses the registry folder; `$MACHINE_HOME` and `~/.machine` still work.
- A release tarball and a Homebrew formula for each tag.

- `dibs take --wait <sec>`, `dibs adopt <device>`, `dibs env [--format json|sh]` and `dibs doctor [--fix]`.
- `port+N` next to `port` leases a derived port such as `port+4000`.
- Discovery: `dibs devices` lists the iOS simulators (`xcrun simctl list -j`), Android AVDs (`emulator -list-avds` and
  each `config.ini`) and cabled phones it finds, each with its class, boot state, serial and lease. A device is named by
  id, udid, AVD name or serial, or by a class: `ios:iphone`, `ios:iphone@27`, `ios:ipad`, `android:phone`,
  `android:tablet`. A class take picks your own lease, then a free device dibs booted, then a shut-down one, newest iOS
  runtime first. An iPhone has the iPhone product family and exactly one integrated display; an Android phone has a
  smallest width under 600 dp. dibs never creates or clones a device.
- `inventory.yaml` is optional and holds overrides only: `exclude`, `pin` (a stable id for a device), `tag` (select with
  `tag:<name>`), `ports`, `pools` and `disk`, each with a default (ports 19000-19999, disk 40 and 15 GB).

- `dibs skill install|remove [--dry-run]` writes or deletes an Agent Skills folder in `~/.agents/skills/dibs` and `~/.claude/skills/dibs`, with a backup of a different folder. The skill is in `skills/dibs` and ships in the npm package.
- A Claude Code plugin `dibs-guard`, in the marketplace `dibs` of this repository, denies `simctl boot`, `simctl create`, `simctl clone` and `emulator -avd`, also for a device the working folder holds, and names `dibs take --boot`. The skill tells agents to boot with `dibs take --boot` and never by hand.
- A registry folder the process cannot write fails with a message that names the sandbox rule; outside git, an unreadable process owner says to pass `--run <id>`. A sweep keeps a process-owned lease whose process exists but whose start time `ps` cannot be read (a sandbox that blocks `ps`).
- `dibs take --boot [--headless]` boots what it leases and answers when it is ready: `simctl boot` and `bootstatus -b` for
  a simulator; for an emulator an explicit free even console port from 5554 to 5682, `-no-snapshot-save`, headless
  (`-no-window -gpu swiftshader_indirect`) with `--headless` or outside a graphical session, a wait for `sys.boot_completed`
  and a check of `adb -s <serial> emu avd name`. The registry records each booted device and its serial; `dibs env` prints
  `DIBS_SERIAL_<ID>`. A failed boot exits 13 and leaves nothing leased or running.
- `dibs give` shuts down only a device dibs booted (`--keep-booted` keeps it running); a device dibs booted and nobody holds
  is shut down after `limits.idle_minutes` (default 30) by the next `take`, `give`, `doctor` or `dibs reap`.
- `limits` in `inventory.yaml`: `max_booted` (default 4), `memory_budget_gb` (default half of `hw.memsize`), `cost_gb` per
  platform (defaults 3 and 4, measured), `idle_minutes` and `boot_timeout_sec`. A boot past the cap or the budget exits 14.
- `dibs run [--take <selector>] [--pool <name>] -- <command>` holds the leases (booting them with `--boot`) and the pool
  slot while the command runs, sets `DIBS_*` variables for it, and kills its whole process group when it ends.
- `dibs doctor` flags unavailable simulators and unusable runtime disk images (not one that shares its image with a usable runtime); `--delete-unavailable` and
  `--delete-stale-runtimes` delete them. Nothing is deleted without a flag.
- `npm run test:real` runs a marked suite that boots one real simulator and one real emulator; it never runs in `npm test`.

### Changed

- **Breaking:** `dibs run` starts its command in its own process group and ends the group with it: a command that left
  background children behind no longer keeps them, and a command that reads the terminal no longer owns it.
- The registry is schema 4 (a table of the devices dibs booted). A registry of an earlier version is upgraded in place and
  keeps its leases; an older dibs refuses the upgraded file. `dibs doctor` no longer flags a booted device that dibs booted itself.
- `dibs doctor` also runs `xcrun simctl` (`list devices`, `runtime list`) when Xcode is installed.

- An inventory that lists `devices:` keeps working as before: it is the allow-list, its ids stay the lease names, and a
  take of plain ids probes nothing new. Without a `devices:` list, every discovered device can be leased and `dibs doctor`
  flags every booted simulator without a lease, so put a simulator you use yourself under `exclude:`.
- A lease is found under every name of a device (id, udid, AVD name, serial). A lease held under a `devices:` list id or a pin cannot be found once the file no longer holds that id: `dibs give` such leases before you remove or rename them.
- A simulator that is booting or shutting down counts as running: it is not handed out, and `booted-without-lease` (exit 6) names it.
- `ports` and `disk` are no longer required in `inventory.yaml`.
- The message of exit 3 says "not a known device"; the code and exit number are the same. A class that matches no
  device is also exit 3.

- **Breaking:** `take port` by an owner that already holds a port returns that port again instead of a second one; ask
  `port port` for two.
- **Breaking:** `give` of an id that holds no lease is an error (exit 9) and releases nothing; it used to succeed.
- **Breaking:** `--checkout <path>` resolves symlinks, so a `give --checkout` through a symlinked path no longer matches a lease
  taken through the same path by an older version.
- **Breaking:** the default owner is no longer the human. Inside git it is the real path of the worktree root; elsewhere it is
  the calling process (pid plus start time). A person passes `--human`.
- **Breaking:** exit 3 now means only "not in the inventory". Booted without a lease is 6, no free port 7, a failed probe 8,
  and the new causes are 9 to 12. Callers that tested for 3 must test for 3, 6 or 7.
- **Breaking:** a missing or silent `simctl`, `adb` or `lsof` is an error (exit 8) and no longer reads as "nothing booted".
  Only the platforms a take needs are probed. The booted state is read under the write lock, and a take of a device another owner holds answers busy before any probe runs.
- Leases of a dead process or a removed worktree are dropped inside the write transaction of every take, list and doctor.
  Run leases live until `give --run`; `doctor` flags run and human leases older than 24 h.
- The registry is schema 4 (earlier: 3). A registry of an earlier version is upgraded in place on first use and keeps its leases and pool
  slots. An older dibs refuses the upgraded file.

- The tool is compiled to `dist/cli.js` and needs Node.js 24 or later.

### Fixed

- Several processes opening a new registry at the same time no longer fail with "database is locked".
- The tests no longer fail when the checkout path contains a space.
