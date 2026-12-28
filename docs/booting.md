# Booting, limits, idle shutdown and saved states

[← dibs README](../README.md)

## Booting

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

## Overlapping calls

Overlapping calls of one owner share a lease: the second call, a `take`, an `adopt` or a `dibs run`, gets the one that the
first call took. If the first call then fails, gets a signal or is a `dibs run` that ends, it leaves the leases and devices
that the second call got or still waits for. With `--boot`, the second call also starts what the first had not started yet.
If all of them fail, the last one shuts down what they started and gives back what they leased. A `dibs run` that shares such
a lease uses it until its command ends.

## Emulators without a window, logs and emulators left running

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

## Shutting down and failed boots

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
next holder got that one without `--boot`. `take --boot` then waits until the device has booted, however long ago the boot began. When that
takes longer than `limits.boot_timeout_sec`, it exits 13 and shuts the device down, unless another call of the owner uses it; the next
`take --boot` boots it again. A `take` without `--boot` and an `adopt` answer with the device as it runs, and `reap` leaves it to its holder.

## Idle shutdown

No daemon watches the clock: `take`, `give`, `doctor` and `reap` shut down idle devices first. When `simctl` or `adb` does not
answer, the devices of the other platform are still shut down, and `reap` then exits 8. An emulator that `adb` leaves out of one
answer keeps its record while its console port is in use. A device dibs booted that has neither a lease nor an idle time gets
its idle time from the next of these calls. An emulator is
killed by its recorded serial only when `adb -s <serial> emu avd name` still answers with the AVD dibs started.

## Limits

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

## Simulators and runtimes that `doctor` flags

`doctor` also reads `simctl`: it flags simulators whose runtime is gone (`unavailable-simulator`) and runtime disk images in
state Unusable (`stale-runtime-volume`, with their size), except an entry that shares its image with a usable runtime: deleting that frees nothing. It deletes nothing unless you pass `--delete-unavailable`
(`simctl delete <udid>`) or `--delete-stale-runtimes` (`simctl runtime delete <id>`). When one of them cannot be deleted, `doctor`
still tries the others, and the one that is left stays a finding with the error in its message.

## Starting an emulator from a saved state

A holder of an Android emulator can save it as it is now, and a later holder can ask to start from there:

`Pixel_10` is the name of an AVD here. Use one that `dibs devices` prints.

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
