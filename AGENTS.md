# dibs — notes for coding agents

dibs is a macOS CLI (Node.js 24+, TypeScript compiled to `dist/cli.js`, npm package `dibs-cli`, commands `dibs` and the
alias `machine`). It keeps exclusive leases of simulators, emulators, devices and ports in one SQLite registry.

## Layout

- `src/cli.ts` — argument parsing, JSON output, exit codes. `src/registry.ts` — leases (all-or-none `take`, `give`,
  `list`, checkout pruning). `src/pools.ts` — pool slots and `run`, disk thresholds. `src/inventory.ts` — the YAML
  inventory and its validation. `src/devices.ts` — reads booted simulators (`simctl`, `adb`) and listening ports (`lsof`).
- `test/` — `node:test` files run directly from the sources; `scripts/` — release notes and the Homebrew formula bump;
  `packaging/dibs.rb` — the formula seed the release workflow copies into the tap.
- `.github/workflows` — `ci.yml` (tests, typecheck, build, packed install) and `release.yml` (a `v*` tag publishes a
  release with the npm tarball, then bumps the formula in `alexxbo/homebrew-tap` over the `TAP_DEPLOY_KEY` secret).

Gate: `npm test`, `npm run typecheck`, `npm run build`.

## Rules

- Tests never touch real devices. Never call `xcrun simctl boot`, `shutdown`, `erase` or `adb` against the real machine
  from a test. Inject `booted` and `listening` sets through `Deps`, or use `type: physical` inventory entries, which
  skip the simulator check.
- Tests and manual runs use a scratch home (`DIBS_HOME` or `MACHINE_HOME` under a temp folder), never `~/.machine`.
- Behaviour is a contract that other projects call: exit codes, JSON shapes, `MACHINE_HOME` and `MACHINE_POOLS_HELD`
  stay as they are unless a change says otherwise in `CHANGELOG.md`.
- A checkout path can contain spaces: build paths with `fileURLToPath`, never `URL.pathname`.
- Node refuses type stripping under `node_modules`, so the installed package runs the compiled `dist/`.
- Never run the release scripts against the real tap; they take a file path.

## Style

English. Code comments only record decisions. Conventional Commits. A user-visible change adds a line under
*Unreleased* in `CHANGELOG.md`. No keys, tokens or personal paths in code or history.
