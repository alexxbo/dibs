# dibs — notes for coding agents

dibs is a macOS CLI (Node.js 24+, TypeScript compiled to `dist/`, command entry `dist/bin.js`, npm package `dibs-cli`, command `dibs`). It keeps exclusive leases of simulators, emulators, devices and ports in one SQLite registry.

## Layout

- `src/bin.ts` — the command's entry: the Node version check, then `cli.ts`, taken from the downloaded release when that
  one is newer than the installed package.
- `src/cli.ts` — argument parsing, JSON output, exit codes. `src/errors.ts` — error codes and their exit codes (one per
  cause). `src/registry.ts` — schema migration, leases (all-or-none `take`, `take --wait`, `give`, `list`, `adopt`) and the
  sweep of dead owners. `src/owner.ts` — default owner (git worktree root, else the owner of the
  `dibs run` around the call, else process pid plus start time).
  `src/doctor.ts` — `doctor`. `src/env.ts` — `env`. `src/saved.ts` — saved emulator states: `save` and what `--saved` loads.
  `src/pools.ts` — pool slots and `run`, disk thresholds.
  `src/inventory.ts` — the optional YAML overrides and their validation. `src/discover.ts` — discovery of simulators, AVDs
  and cabled phones with their class. `src/catalog.ts` — the device list after the overrides, and selectors (id, udid, AVD
  name, serial, class, tag). `src/devices.ts` — probes of booted simulators (`simctl`,
  `adb`) and listening ports (`lsof`); a probe that cannot answer is an error.
- `src/skill.ts` — `dibs skill install|remove`. `skills/dibs/SKILL.md` — the agent skill it writes, with
  `skills/dibs/expo.md`, the Expo and React Native recipe that it links (both ship in the npm package). `.claude-plugin/marketplace.json` and `plugins/dibs-guard` — the optional Claude Code hook plugin.
- `src/update.ts` — the daily look for a newer dibs in a detached process, its `update.json` and locks, the lines a
  terminal gets, `dibs update [auto|notify|off]` and the `update` field of `doctor`.
- `src/selfupdate.ts` — download, checksum and switch of a release, and its lock. `src/store.ts` — the folder of downloaded
  releases and which one `bin.ts` runs; installs that are already out read it, so `current` and `dist/cli.js` keep their names.
- `src/interrupt.ts` — what a signal does to a `take --boot`, and to a `run --take` before its command starts.
- `src/boot.ts` — boot and shutdown of a device, console ports. `src/bootcall.ts` — the steps of a
  `take` or `run` that boots devices (waiting, reap, boot, and what a failed or signalled call ends and gives back).
  `src/lifecycle.ts` — the table of devices dibs booted, the cap and memory budget, idle `reap`. `src/hygiene.ts` — `doctor`'s read of unavailable simulators and unusable
  runtime images.
- `README.md` — what dibs is, install, everyday commands. `docs/` — the reference, one page per topic; a change of behaviour
  updates the page that states it. "README" in a test comment means `README.md` and `docs/`.
- `test/` — `node:test` files run directly from the sources; `test/exit-when-written.ts` — loaded by `npm test` into the
  runner and each test file's process, so that none ends before its results are written out;
  `scripts/` — the split of the test files over the two CI machines (`test-part.sh`), release notes, the version rule (`check-version.sh`), the Homebrew formula bump, its install check (GitHub runners only) and npm's `prepare`;
  `packaging/dibs.rb` — the formula seed the release workflow copies into the tap on every stable release.
- `.github/workflows` — `ci.yml` (the tests in two parts on two machines, with typecheck, build and packed install on the
  first; the job `build`, which `main` requires, passes only when both parts did), `formula.yml` (installs the formula on a
  pull request that changes the packaging), `release.yml` (a `v*` tag on `main` waits for the CI run of the tagged commit on
  `main` to pass, without running the tests again, and publishes a release with the npm
  tarball, unless only its third number grew while the release has *Changed* or *Removed* entries or a new
  `SCHEMA_VERSION`; for a stable version it then installs the formula and pushes it to `alexxbo/homebrew-tap` over the
  `TAP_DEPLOY_KEY` secret) and `rerun.yml` (reruns a CI, formula or release run whose failed jobs got no machine from
  GitHub).

Gate: `npm test`, `npm run typecheck`, `npm run build`.

## Rules

- Tests never touch real devices. Never call `xcrun simctl boot`, `shutdown`, `erase` or `adb` against the real machine
  from a test. Inject `booted` and `listening` sets through `Deps`, or use `type: physical` inventory entries, which
  skip the simulator check.
- `cli()` in `test/helpers.ts` puts stand-in `xcrun`, `adb`, `lsof` and `sandbox-exec` scripts first on `PATH`, which know no booted
  device, no used port and no sandbox, so no probe reads the real machine. A test whose answer depends on what a probe sees passes its own
  (`stubTools`), and one that starts dibs without `cli()` puts them on `PATH` itself. A test of discovery also needs
  `plutil` and `emulator` stand-ins that answer with recorded output: use `stubDiscovery`, and keep `ANDROID_HOME` and
  `ANDROID_AVD_HOME` in the scratch home (`cli()` does).
- `test/real/` is the only place a test may boot a real simulator or emulator, and only under `npm run test:real`. It
  boots devices dibs itself leases and shuts down only those, besides the idle ones below. `test/*.test.ts` use
  `stubLifecycle` for boot and shutdown.
- A boot test uses `machine()` of `test/controlled.ts`: it drives `src/bootcall.ts` in the test process on a clock that
  moves only while the test waits. It starts a real dibs (`test/machine.ts`) only for what needs a process: the command
  line, `dibs run`, a signal to the process, a killed dibs, a tool call that is held while it blocks. The stand-in tools of
  both behave as `test/fixtures/stand-ins.ts` says.
- Tests and manual runs use a scratch home (`DIBS_HOME` or `MACHINE_HOME` under a temp folder), never `~/.machine`.
  The one exception is `test/real/`: it runs dibs against the registry of the person who runs it (`DIBS_HOME`,
  `MACHINE_HOME`, else `~/.machine`), because real devices are shared and only that registry knows who holds them. It
  leases a device there under a run id of its own before it boots it, skips when dibs refuses, and gives it back. As any
  take there, it also shuts down devices dibs booted that are past `limits.idle_minutes`. The
  source tree's dibs opens that registry, so a change of `SCHEMA_VERSION` upgrades it, and every older installed dibs
  then refuses it.
- Behaviour is a contract that other projects call: exit codes, JSON shapes, `MACHINE_HOME` and `MACHINE_POOLS_HELD`
  stay as they are unless a change says otherwise in `CHANGELOG.md`.
- A checkout path can contain spaces: build paths with `fileURLToPath`, never `URL.pathname`.
- Node refuses type stripping under `node_modules`, so the installed package runs the compiled `dist/`.
- Never run the release scripts against the real tap; they take a file path.

## Style

English. Code comments only record decisions. Conventional Commits. A user-visible change adds a line under
*Unreleased* in `CHANGELOG.md`. No keys, tokens or personal paths in code or history.
