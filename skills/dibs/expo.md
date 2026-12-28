# Launch an Expo or React Native app on a leased device

Take the ports with the device, `dibs take ios:iphone --boot port port+4000`: `port` is for Metro, `port+4000` for
Maestro. Name the device and the port in every command. Without them the tools pick any booted device and port 8081,
which can be another agent's.

`<IOS>` and `<ANDROID>` are the device ids from `dibs env`, in capitals with `_` for each other character (the names
`dibs env --format sh` prints). A new shell has no variables: run `eval "$(dibs env --format sh)"` in it first
(with your `--run <id>` if you took with one). In a sandbox do not use `eval`: run `dibs env` on its own and write its
ids and ports in place of the `$DIBS_` variables.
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
