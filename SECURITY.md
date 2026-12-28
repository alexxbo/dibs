# Security policy

## Supported versions

Only the latest release receives fixes.

## Reporting a vulnerability

Please report privately through GitHub: open the repository's **Security** tab, choose **Report a vulnerability**
and describe the problem. Do not open a public issue for it.

Include the dibs version (`dibs --version`, or `brew info dibs` or `npm ls -g dibs-cli` for 0.3.0 and older; a build from source says
`0.0.0-dev`, so add the commit), your macOS and Node.js versions and the steps to
reproduce. You can expect a first answer within a week. Fixes ship in a new release and are credited in
`CHANGELOG.md` unless you prefer otherwise.

## Scope

dibs keeps a registry file, `leases.db`, in its home folder (`$DIBS_HOME`, `$MACHINE_HOME` or `~/.machine`), and reads
an `inventory.yaml` next to it. It writes `emulator-<avd>.log`, `skill-backups`, `update.json` and the two locks
`update.lock` and `update-check.lock` there too.

What it sends over the network: once a day, one `GET` of
`https://raw.githubusercontent.com/alexxbo/homebrew-tap/main/Formula/dibs.rb` with the User-Agent `dibs`, from a
separate process after a command has answered. GitHub sees your IP address. dibs sends no version, name or device.
It takes only the version number from the answer and downloads and installs nothing. `dibs update off` or
`DIBS_NO_UPDATE_CHECK=1` stops the request; with `CI` set and in a build from source there is none. The `adb`, `emulator`
and Xcode tools that dibs runs have their own network use.

What it runs:

- To read state: `xcrun simctl`, `xcrun xctrace`, `plutil`, `emulator -list-avds`, `adb`, `lsof`, `sandbox-exec`, `ps`, `git`,
  `launchctl` and the `config.ini` of your Android virtual devices.
- To change devices: `simctl boot`, `bootstatus` and `shutdown`, `emulator` to start an emulator, `adb emu kill` to end
  one, `adb emu avd snapshot save` for `dibs save`, and, only with their `doctor` flags, `simctl delete` of unavailable
  simulators and of unusable runtime images.
- The command you give to `dibs run`.

### Trust model

All callers that can use one registry trust each other. `--run`, `--checkout` and `--human` are labels, not
credentials: any caller can name any owner, and then gives back or uses that owner's leases without `--force`. dibs
keeps agents from taking each other's devices by mistake. It does not stop one that means to.

dibs creates its home folder for your account only (mode 0700, `leases.db` and the emulator logs 0600). It does not
change the mode of a folder or file that already exists, such as one of an older dibs: `chmod -R go= ~/.machine` closes
it.

### In scope

- Another user account changing leases or reading data through a registry folder that dibs created.
- Command injection through resource names, owner ids, notes or inventory values into the commands dibs runs.
- A lease being released or taken by a caller that neither names its owner nor passes `--force`.
- The release tarball and the Homebrew formula update.

Out of scope: the command you pass to `dibs run`, which runs with your own permissions, and problems in Xcode, the
Android tools, Node.js or Homebrew.

## Release builds

Each release publishes an npm tarball with a `.sha256` file. Check a download against it.
