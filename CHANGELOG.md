# Changelog

All notable changes to this project are documented here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and the project follows
[Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Added

- First public version, ported from a private tool: exclusive leases of simulators, emulators, devices and ports in one
  SQLite registry, all-or-none takes, pools of heavy-command slots and JSON output.
- The command `dibs`, with `machine` kept as an alias for projects that still call the old name. The npm package is `dibs-cli`.
- `$DIBS_HOME` chooses the registry folder; `$MACHINE_HOME` and `~/.machine` still work.
- A release tarball and a Homebrew formula for each tag.

- `dibs take --wait <sec>`, `dibs adopt <device>`, `dibs env [--format json|sh]` and `dibs doctor [--fix]`.
- `port+N` next to `port` leases a derived port such as `port+4000`.

### Changed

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
- The registry is schema 3. A registry of an earlier version is upgraded in place on first use and keeps its leases and pool
  slots. An older dibs refuses the upgraded file.

- The tool is compiled to `dist/cli.js` and needs Node.js 24 or later.

### Fixed

- Several processes opening a new registry at the same time no longer fail with "database is locked".
- The tests no longer fail when the checkout path contains a space.
