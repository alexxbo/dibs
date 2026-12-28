---
name: dibs
description: Take an iOS Simulator, Android emulator, cabled phone or port with the dibs command before you use one, so agents on this Mac do not fight over devices. Use when a task runs an app, a test or a build on a simulator, an emulator or a device, or needs a free Metro or debug port.
---

# Devices and ports with dibs

Several agents and people share this Mac's simulators, emulators and ports. `dibs` keeps one registry of who holds
what. Take what you need, use only what it returned, give it back.

## When `dibs` is installed (`command -v dibs`)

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
   eval "$(dibs env --format sh)"     # or DIBS_DEVICE_<ID>, DIBS_SERIAL_<ID>, DIBS_PORT, DIBS_PORT_PLUS_4000
   ```

3. Work on the leased device. Pass its udid to `xcrun simctl`, Xcode and Maestro, and the serial of an emulator dibs
   booted (`$DIBS_SERIAL_<ID>`, `booted_serial` in `dibs env`) to `adb -s`; `adb` rejects the AVD name. `--boot` has already booted it and waited until it is ready; if you hold it shut down, run the same
   `dibs take ... --boot` again. Never boot it by hand. Outside git, or if you took with `--run`, load the variables first,
   so the command names the device by `$DIBS_DEVICE_<ID>` or `$DIBS_SERIAL_<ID>`: `eval "$(dibs env --run <id> --format sh)"`.
4. A clean emulator, only when the task needs one: `dibs take android:phone --boot --headless --saved` starts an
   Android emulator from the state that `dibs save <emulator>` wrote, and **discards** every app, file and setting that
   came after that save, on every such call. Exit 2 means another of your own runs or boots uses it. Exit 13 says there is no usable state: take it without `--saved`, or set it up and save it
   again. Run `dibs save` only when the task asks for it: it replaces the state that later holders get.

5. Give back when you are done, also after a failure:

   ```sh
   dibs give                          # shuts down what dibs booted; --keep-booted leaves it running
   dibs give --run <id>               # instead, if you took with --run
   ```

   Check the list that `give` prints: it names the leases given back. From another folder (a separate repository inside
   the worktree, a folder outside git) or with another `--run` id than the take, `give` acts for that other owner and yours
   stay. When that owner holds nothing, the list is empty, still with exit 0. Run `give` the way you ran the take.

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
- Exit 6 means a device runs without a lease and may be in use. Leave it alone.
- Outside git, a `dibs` call inside `$(...)` or in the background can belong to a subshell that ends at once: without
  `--run` it sees none of your leases, and a lease it takes is dropped. Inside the command of a
  `dibs run --take`, a call without a flag has the owner of that run and sees its leases.
- An empty `--run` or `--checkout` value and a `--checkout` path that does not exist are errors (exit 1). So is a git
  that cannot say whether the folder is in a worktree: the message names the cause.
- `dibs devices` lists what exists with class, state and holder. `dibs doctor` shows stale leases, among them
  one of a killed `dibs run`.

## Launch an Expo or React Native app

Take the ports with the device, `dibs take ios:iphone --boot port port+4000`: `port` is for Metro, `port+4000` for
Maestro. Name the device and the port in every command. Without them the tools pick any booted device and port 8081,
which can be another agent's.

`<IOS>` and `<ANDROID>` are the device ids from `dibs env`, in capitals with `_` for each other character (the names
`dibs env --format sh` prints). A new shell has no variables: run `eval "$(dibs env --format sh)"` in it first
(with your `--run <id>` if you took with one).
Run the lines you need, from the app's folder. Metro and an `expo run` command stay running: start each in the background.

```sh
# Expo: build, install, start Metro
npx expo run:ios --device "$DIBS_DEVICE_<IOS>" --port "$DIBS_PORT"
# If Metro already ran and the app has no expo-dev-client, this iOS build gets no port: use the relaunch below
npx expo run:android --device "$DIBS_DEVICE_<ANDROID>" --port "$DIBS_PORT"          # the AVD name
# React Native without Expo: Metro first, then the build
npx react-native start --port "$DIBS_PORT"
npx react-native run-ios --udid "$DIBS_DEVICE_<IOS>" --port "$DIBS_PORT" --no-packager
# This iOS build looks for Metro on 8081: when run-ios ends, relaunch the app on your port
xcrun simctl launch --terminate-running-process "$DIBS_DEVICE_<IOS>" <bundle-id> -RCT_jsLocation "localhost:$DIBS_PORT"
npx react-native run-android --deviceId "$DIBS_SERIAL_<ANDROID>" --port "$DIBS_PORT" --no-packager   # the adb serial
# Maestro
maestro --udid "$DIBS_DEVICE_<IOS>" --driver-host-port "$DIBS_PORT_PLUS_4000" test flow.yaml
maestro --udid "$DIBS_SERIAL_<ANDROID>" --driver-host-port "$DIBS_PORT_PLUS_4000" test flow.yaml
```

To start an app that is already installed, start Metro alone (`npx expo start --port "$DIBS_PORT"`, or
`npx react-native start --port "$DIBS_PORT"`), then open the app on your device:

```sh
# Android: let the emulator reach Metro on this Mac
adb -s "$DIBS_SERIAL_<ANDROID>" reverse "tcp:$DIBS_PORT" "tcp:$DIBS_PORT"
# An app with expo-dev-client: <slug> is the app config slug in lower case, keeping only letters, digits, + - and .
xcrun simctl openurl "$DIBS_DEVICE_<IOS>" "exp+<slug>://expo-development-client/?url=http%3A%2F%2F127.0.0.1%3A$DIBS_PORT"
adb -s "$DIBS_SERIAL_<ANDROID>" shell am start -a android.intent.action.VIEW -d "exp+<slug>://expo-development-client/?url=http%3A%2F%2F127.0.0.1%3A$DIBS_PORT"
# An app without it: <bundle-id> and <package> are the app's own
xcrun simctl launch --terminate-running-process "$DIBS_DEVICE_<IOS>" <bundle-id> -RCT_jsLocation "localhost:$DIBS_PORT"
adb -s "$DIBS_SERIAL_<ANDROID>" shell monkey -p <package> 1
```

On Android, an app without expo-dev-client keeps the port it was built with: build it again when your port changes.
On iOS, `-RCT_jsLocation` lasts for one launch: a Maestro flow that runs `launchApp` must pass it under `arguments:`.
Do not use `expo start --ios` or `--android`, or the `i` and `a` keys of Metro: they choose the device themselves.

## When `dibs` is missing

Do not create a device and do not install anything yourself. Without `dibs` nothing boots a device for you. Ask the developer which simulator or emulator to use, or
use the one they named in the task, and run it with plain `xcrun simctl` or `emulator`. Never create a new device.
Tell the developer once that this project works better with the lease tool:

```sh
brew install alexxbo/tap/dibs && dibs skill install
```

Then go on with the device they named. The same commands work without `dibs`; only the lease is missing.
