# Security policy

## Supported versions

Only the latest release receives fixes.

## Reporting a vulnerability

Please report privately through GitHub: open the repository's **Security** tab, choose **Report a vulnerability**
and describe the problem. Do not open a public issue for it.

Include the dibs version (`npm pack` tarball name or release tag), your macOS and Node.js versions and the steps to
reproduce. You can expect a first answer within a week. Fixes ship in a new release and are credited in
`CHANGELOG.md` unless you prefer otherwise.

## Scope

dibs keeps a registry file, `leases.db`, in its home folder (`$DIBS_HOME`, `$MACHINE_HOME` or `~/.machine`), and reads
an `inventory.yaml` next to it. It runs `xcrun simctl`, `xcrun xctrace`, `plutil`, `emulator -list-avds`, `adb` and `lsof` to read state, reads the
`config.ini` of your Android virtual devices, and runs the command you give to `dibs run`. In scope:

- Another user or process changing leases or reading data through the registry file or its folder.
- Command injection through resource names, owner ids, notes or inventory values into the commands dibs runs.
- A lease of one owner being released or taken by another without `--force`.
- The release tarball and the Homebrew formula update.

Out of scope: the command you pass to `dibs run`, which runs with your own permissions, and problems in Xcode, the
Android tools, Node.js or Homebrew.

## Release builds

Each release publishes an npm tarball with a `.sha256` file. Check a download against it.
