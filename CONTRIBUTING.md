# Contributing

Thanks for helping. Bug reports, ideas and pull requests are welcome. Please follow the
[Code of Conduct](CODE_OF_CONDUCT.md).

## Build

You need macOS and Node.js 24 or later.

```sh
npm install
npm run build    # compiles src to dist/cli.js
```

## Test

The gate for every change:

```sh
npm test
npm run typecheck
npm run build
```

`npm run test:real` is the marked suite of real devices: it boots one real simulator and one real emulator and shuts each down
again. It runs only when you ask for it; `npm test` never selects it.

Tests run the TypeScript sources directly. A test states the intent it protects and fails on a describable bug.
Tests never touch real simulators, emulators or devices: they inject booted devices or use physical-device entries in
a scratch home folder. Never point a test at your real `~/.machine`. `AGENTS.md` has the rules for agents.

## Commits and pull requests

- Commit subjects and pull request titles follow [Conventional Commits](https://www.conventionalcommits.org/):
  `feat:`, `fix:`, `docs:`, `test:`, `refactor:`, `perf:`, `chore:`, optionally with a scope. Add `!` and a
  `BREAKING CHANGE:` footer for a change that breaks a command, an exit code or the JSON output.
- Keep a pull request to one change and say how you checked it.
- Add a line under *Unreleased* in `CHANGELOG.md` for anything a user notices. The release workflow publishes the
  section of the tag's version and fails when there is none.
- Code comments record decisions, not what the code says.

## Releases

A maintainer moves *Unreleased* under the new version in `CHANGELOG.md`, then pushes a tag `vX.Y.Z` (a tag with a `-`
is a pre-release). The tag is the only source of the version. The workflow attaches the npm tarball to a GitHub
release and updates the Homebrew formula.

## Licence

Contributions are under the [MIT licence](LICENSE).
