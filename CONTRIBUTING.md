# Contributing

Thanks for helping. Bug reports, ideas and pull requests are welcome. Please follow the
[Code of Conduct](CODE_OF_CONDUCT.md).

## Build

You need macOS and Node.js 24 or later.

```sh
npm install
npm run build    # compiles src to dist/; the command is dist/bin.js
```

## Test

The gate for every change:

```sh
npm test
npm run typecheck
npm run build
```

CI runs the same tests in two parts on two machines and the job `build` passes only when both parts did.
`scripts/test-part.sh` says which files each part runs; a new test file runs in the second part without an edit.

`npm run test:real` is the marked suite of real devices: it boots one real simulator and one real emulator and shuts each down
again. It runs on real devices only when you ask for it: `npm test` runs it only on stand-in tools.

It is the one exception to the scratch home below: it uses your dibs registry (`DIBS_HOME`, `MACHINE_HOME`, else
`~/.machine`), so it leaves alone what others hold there and keeps the limits of your `inventory.yaml`. It leases each
device under a run id `real-suite-…`, skips a device that dibs refuses, and gives the lease back. As any `take` there, it
also shuts down devices dibs booted that are past `limits.idle_minutes`. If you kill it, find the `real-suite-…` run in
`dibs list` and give it back with `dibs give --run <id>`. It runs the dibs of your source tree on that registry, so a
branch that changes the registry schema upgrades it, and every older installed dibs on the Mac then refuses that registry
until you update it.

Tests run the TypeScript sources directly. A test states the intent it protects and fails on a describable bug.
Tests never touch real simulators, emulators or devices: they inject booted devices or use physical-device entries in
a scratch home folder. Never point a test outside `test/real/` at your real `~/.machine`. `AGENTS.md` has the rules for agents.

## Commits and pull requests

- Commit subjects and pull request titles follow [Conventional Commits](https://www.conventionalcommits.org/):
  `feat:`, `fix:`, `docs:`, `test:`, `refactor:`, `perf:`, `chore:`, optionally with a scope. Add `!` and a
  `BREAKING CHANGE:` footer for a change that breaks a command, an exit code or the JSON output.
- Keep a pull request to one change and say how you checked it.
- Add a line under *Unreleased* in `CHANGELOG.md` for anything a user notices. The release workflow publishes the
  section of the tag's version and fails when there is none.
- Code comments record decisions, not what the code says.

## When GitHub has no free macOS machine

GitHub cancels a job that gets no machine for 15 minutes, before any step runs. The workflow *Rerun unacquired jobs* then
reruns it, up to attempt 10, for CI, the formula check and releases. Wait for that: a merge needs a green `build`, and a release needs no
new tag. After attempt 10, a maintainer selects *Re-run failed jobs* on the run. A job that started and failed is not
rerun: read its log.

## Releases

A release that changes what a command does, removes something or raises `SCHEMA_VERSION` raises the first or second
number: dibs tells people by those two numbers that commands behave differently, and with `dibs update auto` it installs by
itself only a release that keeps both. Write such a change under *Changed* or
*Removed* in `CHANGELOG.md`. The release workflow refuses a tag that raises only the third number when its section has one
of the two, or when `SCHEMA_VERSION` differs from the previous release. It cannot see a change written under another
heading. Before you push a tag, run `scripts/check-version.sh X.Y.Z`: a refused tag stays and costs a version number.

A maintainer moves *Unreleased* under the new version in `CHANGELOG.md`, then pushes a tag `vX.Y.Z` (a tag with a `-`
is a pre-release). The tag is the only source of the version; `package.json` says `0.0.0-dev`, so a build from source
cannot pass for a release. The release does not run the tests again. It waits up to 20 minutes for the CI run of the tagged commit on `main`, and
publishes nothing without a passed run. When CI passes only later, select *Re-run failed jobs* on the release run.

The workflow refuses a tag of another form or on a commit
that is not on `main`, attaches the npm tarball to a GitHub release and updates the Homebrew formula.

GitHub refuses to move or delete a `v*` tag, so check it before you push it: a wrong tag stays and costs the next version
number.

The tarball carries `yaml`, so a fix in `yaml` reaches users only through a new release. Dependabot opens the pull request
for it; add the line under *Unreleased* yourself.

The formula is updated for a stable version only, and only when that version is not lower than the one in the tap. Before
the push, the workflow runs `brew install`, `brew test` and `brew audit` on the filled-in formula. The workflow *Formula*
does the same on a pull request that changes the packaging. If the formula job fails, the release notes say that
Homebrew does not have the version. If the cause is outside the repository (the deploy key, the tap, GitHub), repair it
and select *Re-run failed jobs*: success removes that line. A re-run uses the tagged commit, so a cause in the repository
needs a new version.

## Licence

Contributions are under the [MIT licence](LICENSE).
