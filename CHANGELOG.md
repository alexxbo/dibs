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

### Changed

- The tool is compiled to `dist/cli.js` and needs Node.js 24 or later.

### Fixed

- Several processes opening a new registry at the same time no longer fail with "database is locked".
- The tests no longer fail when the checkout path contains a space.
