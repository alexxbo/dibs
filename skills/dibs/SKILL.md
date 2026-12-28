---
name: dibs
description: Take an iOS Simulator, Android emulator, cabled phone or port with the dibs command before you use one, so agents on this Mac do not fight over devices. Use when a task runs an app, a test or a build on a simulator, an emulator or a device, or needs a free Metro or debug port.
---

# Devices and ports with dibs

Several agents and people share this Mac's simulators, emulators and ports. `dibs` keeps one registry of who holds
what. Take what you need, use only what it returned, give it back.

## When `dibs` is installed (`command -v dibs`)

### If your agent runs in a sandbox

Run every `dibs` call as a command of its own: nothing before it, and no `cd`, `&&`, `;`, pipe or `$(...)`. A sandbox
can stop the tools that `dibs` asks (`simctl`, `adb`, `lsof`), and then `dibs` exits 8.

  A sandbox that closes the registry folder stops it earlier, with exit 1 and `cannot use the registry`.
- On either of these in Claude Code, ask the developer to add `"dibs *"` to `sandbox.excludedCommands` in the Claude Code
  settings. Do not change the settings yourself. It applies only to a call that is the whole command. Tell the developer
  that the command of a `dibs run` then runs outside the sandbox too. In the sandbox of another agent, ask the developer
  to let `dibs` run outside it.
- Do not use `eval "$(dibs env --format sh)"`, also after that change. It stays in the sandbox, hides the error and
  leaves the variables empty, and the next command runs without your device and port. Run `dibs env` on its own, read the
  answer, and write the ids and ports into your commands.

### Can another agent share your worktree?

Inside git the owner of a lease is the worktree, not you; a submodule is part of the worktree around it. All agents in one
worktree are one owner: an agent and its subagent, or two sessions in one folder. Your `take` then gets the device and port
that the other agent holds, with exit 0. **A bare `dibs give` is for the whole worktree:** it gives back every lease and shuts down what dibs booted, also
under the other agent.

If another agent may share your worktree, or you are not sure, pass your own `--run <id>` to every `take`, `env` and
`give` below, and also to `save`, `adopt` and `run`. Do the same outside git: there the owner is the parent shell of
`dibs`, which a tool that starts a fresh shell for every command loses at once. Only `dibs run --take` keeps its leases there
without a flag, until its command ends.

```sh
dibs take ios:iphone --boot port --run agent-login-fix
dibs env --run agent-login-fix
dibs give --run agent-login-fix   # when you are done
```

Write the id literally, chosen once, and name your own part of the work, so that a parent and its subagent do not choose
the same one. Never build it from the clock or a random number: each command would get a new one and the lease would
never be given back. A `--run` lease lasts until you give it back.

1. Take. Ask for a class, not a name. The take is all or none and fails at once when busy (exit 2):

   ```sh
   dibs take ios:iphone --boot port   # classes: ios:iphone, ios:iphone@27, ios:ipad, android:phone, android:tablet
   dibs take ios:iphone android:phone --boot --headless port port+4000   # --headless: emulator without a window; port+4000 is a second port 4000 above the first
   ```

2. Read what you hold. Use only these ids and ports, nothing else:

   ```sh
   dibs env                           # JSON: devices[].udid / avd / serial, ports[].port
   eval "$(dibs env --format sh)"     # not in a sandbox; DIBS_DEVICE_<ID>, DIBS_SERIAL_<ID>, DIBS_PORT, DIBS_PORT_PLUS_4000
   ```

3. Work on the leased device. Pass its udid to `xcrun simctl`, Xcode and Maestro, and the serial of an emulator dibs
   booted (`$DIBS_SERIAL_<ID>`, `booted_serial` in `dibs env`) to `adb -s`; `adb` rejects the AVD name. `--boot` has already booted it and waited until it is ready; if you hold it shut down, run the same
   `dibs take ... --boot` again. Never boot it by hand. If you took with `--run`, pass it to `env` too: `dibs env --run <id>`, or outside a sandbox
   `eval "$(dibs env --run <id> --format sh)"` before the command that uses the variables.
4. A clean emulator, only when the task needs one: `dibs take android:phone --boot --headless --saved` starts an
   Android emulator from the state that `dibs save <emulator>` wrote, and **discards** every app, file and setting that
   came after that save, on every such call. Exit 2 means another agent holds the emulator, or another of your own runs or
   boots uses it. Exit 13 says there is no usable state: take it without `--saved`, or set it up and save it
   again. Run `dibs save` only when the task asks for it: it replaces the state that later holders get.

5. Give back when you are done, also after a failure:

   ```sh
   dibs give                          # shuts down what dibs booted; --keep-booted leaves it running
   dibs give --run <id>               # instead, if you took with --run
   ```

   Check the list that `give` prints: it names the leases given back. From another folder (a separate repository inside
   the worktree, a folder outside git) or with another `--run` id than the take, `give` acts for that other owner and yours
   stay. When that owner holds nothing, the list is empty, still with exit 0. Run `give` the way you ran the take.

### One command that needs a device

`dibs run` takes, boots, runs your command and gives everything back when the command ends, also after a failure:

```sh
dibs run --take ios:iphone --boot -- npm run e2e
```

The command gets the `DIBS_` variables. To put one into an argument, expand it inside the command, in a script or in
`sh -c '...'`: your own shell does not have it. `dibs run` exits with the command's code; an error of `dibs` itself is a
JSON line with `error` on stderr. `dibs run --pool <name> -- <command>` waits for a free slot of a pool that the developer
set in `inventory.yaml`; use it for a heavy build when the project names a pool.

Rules:

- Never boot, create, clone, erase, snapshot or shut down a simulator or emulator by hand, and never touch one that `dibs` did not
  give you. Do not run `xcrun simctl boot`, `xcrun simctl create` or `emulator -avd`: `dibs take --boot` boots, `dibs give`
  shuts down.
- Exit 14 means the boot would pass the cap on running devices or the memory budget. Give back what you do not need and
  try again later; `--wait` does not retry it. Exit 13 means the device did not boot, or its lease ended while it
  booted or before the command of `dibs run` started; a failed boot gives back only what that take leased, so a device you
  already held and still hold stays yours.
- A warning that the cap counts only the devices `dibs` booted means the tool of the other platform is broken or does not answer.
  Your device is ready to use.
- Exit 11 means other `dibs` calls kept the registry locked. A `take` without `--boot` took nothing: run it again; `take --wait`
  does it for you. A `give` that exits 11 may have left your leases: run it again. After a `take --boot` or `dibs run`, check
  `dibs list` and give back what is still yours. The command of `dibs run` may have run already: check before you repeat it.
- Busy (exit 2) means someone holds it. Take another class or device, or retry with `--wait <seconds>`. Do not take
  the device by other means and do not `dibs give --force` a lease that is not yours.
- Exit 3 means `dibs` knows no such device, class or pool. For a device or class, run `dibs devices` and take what it
  lists; do not create one. For a pool, check the name with the developer.
- Exit 5 means no slot of the pool became free in time, and the command did not run. Try again later.
- Exit 6 means a device runs without a lease and may be in use. Leave it alone.
- Exit 7 means `dibs` cannot give a port; the message names the cause. When it is about the port 4000 above one that you
  hold, give that port back with `dibs give port:<number>` and take both in one call: `dibs take port port+4000`. Else
  give back the ports you do not need, or tell the developer. Do not use a port that `dibs` did not give you.
- Exit 8 means a tool that `dibs` asks is missing, failed or did not answer; the message names it. In a sandbox, see
  above. Else tell the developer. After a `give` that exits 8, the lease can be gone while the device still runs: tell
  the developer that too.
- Exit 9 means `give` or `save` named something you hold no lease of, and nothing changed. Check your `--run` id and
  folder with `dibs list`.
- Outside git, a `dibs` call inside `$(...)` or in the background can belong to a subshell that ends at once: without
  `--run` it sees none of your leases, and a lease it takes is dropped. Inside the command of a
  `dibs run --take`, a call without a flag has the owner of that run and sees its leases.
- An empty `--run` or `--checkout` value and a `--checkout` path that does not exist are errors (exit 1). So is a git
  that cannot say whether the folder is in a worktree: the message names the cause.
- Never run `dibs update`, also not `dibs update auto`, `notify` or `off`: it replaces the dibs and this skill for every
  agent on this Mac, and only the developer decides that. A line that says a newer dibs is out is for the developer.
- `dibs devices` lists what exists with class, state and holder. `dibs doctor` shows stale leases, among them
  one of a killed `dibs run`. It exits 10 when it has findings: read them, the command did not fail. Run `doctor` with
  `--fix` or a `--delete-` flag only when the developer asks: these change what others hold or have.

## Launch an Expo or React Native app

Before you start an Expo or React Native app, Metro or a Maestro flow, read [expo.md](expo.md), in the folder of this
file: without the device and the port in every command, the tools take those of another agent.

## When `dibs` is missing

A shell that finds no `dibs` does not prove that this Mac has none: `brew upgrade` removes the command while it installs
the new version. Look for the registry before you do anything else:

```sh
ls "${DIBS_HOME:-${MACHINE_HOME:-$HOME/.machine}}/leases.db"
```

Only `No such file or directory` means that `dibs` was never set up here. On any other error, act as if the registry is
there.

### The registry is there

`dibs` is set up on this Mac and its leases still hold: another agent may have the device that your task names. Wait one
minute and run your `dibs` command again, up to five times. Until it works, use only the devices and ports that `dibs`
already gave you.

If the fifth try finds no `dibs` either, stop and use no other device. Tell the developer that this shell does not find
`dibs`, but its registry is on this Mac. If the command is gone, `brew install alexxbo/tap/dibs` brings it back. If they
removed `dibs` on purpose, they end these stops by deleting the registry file: name its path. Leave both to the developer.

### There is no registry

Do not create a device and do not install anything yourself. Without `dibs` nothing boots a device for you. Ask the
developer which simulator or emulator to use, or use the one they named in the task, and run it with plain `xcrun simctl`
or `emulator`.
Tell the developer once that this project works better with the lease tool:

```sh
brew install alexxbo/tap/dibs && dibs skill install
```

Then go on with the device they named; only the lease is missing. Where a command here or in [expo.md](expo.md) has a
`$DIBS_` variable, `dibs` is what sets it: write the udid, AVD name, serial or a free port in its place.
