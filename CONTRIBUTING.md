# Contributing

Thank you for your interest in contributing to Archon!

## Getting Started

1. Fork the repository
2. Clone your fork
3. Install dependencies: `bun install`
4. Copy `.env.example` to `.env` in the Archon checkout and configure it for the source server. This file loads after CWD env stripping, without overriding remaining process values, and before `~/.archon/.env` and `<cwd>/.archon/.env`. It is for development settings only. If any file at the checkout root whose name starts with `.env` (`.env.local`, `.envrc`, ...) names `ARCHON_HOME`, `HOME`, `USERPROFILE`, `ARCHON_DOCKER`, `WORKSPACE_PATH`, `PATH` or a GitHub App key (`GITHUB_APP_*`), the source CLI and server refuse to start and name the file and key. Set those in `~/.archon/.env` (or `ARCHON_HOME/.env`) or export them in your shell; an export is used as is. [Environment variables](packages/docs-web/src/content/docs/reference/environment.md) says how this differs from a target repository's `.env`.
5. Start development: `bun run dev`. It uses `~/.archon` unless `ARCHON_HOME` is set; see [Running a checkout](#running-a-checkout) before you run a branch.

`bun run dev` shortens the server's log to its last lines. For the full log, run `bun --cwd packages/server run dev`. In a git worktree the server takes a port of its own between 3190 and 4089, the same one each time, and the next free one when that is taken (`worktree_port_reallocated` in the log). `PORT` overrides it and is never moved.

## Development Workflow

### Running a checkout

Archon applies its schema migrations when it opens a database. Running a checkout's CLI or server against your own `~/.archon` writes that branch's unmerged schema into your live database, and the additive-only rule means it stays there.

`bun run validate`, `bun run check:changed` and the test runners (`bun run test`) need nothing from you: they run on a scratch home of their own with `DATABASE_URL` blank, and remove the home afterwards.

Before you start a checkout's CLI or server by hand, give it its own home and remove it afterwards:

```bash
export ARCHON_HOME="$(mktemp -d)"
```

If `DATABASE_URL` is set, in your shell or in the checkout's `.env`, unset it or point it at a scratch database you create and drop. A scratch home does not change which database `DATABASE_URL` names. Copy `config.yaml` into the scratch home when the change needs your configuration; do not copy `archon.db` or credentials.

A build running from inside an Archon home's `workspaces/` (a run's worktree or a managed clone) refuses to open any database, SQLite or PostgreSQL, while `ARCHON_HOME` names that home, and prints this instruction. The check reads only the home: once `ARCHON_HOME` is a scratch directory, a `DATABASE_URL` is opened as given, live or not. Set a scratch home rather than routing around the refusal.

### Code Quality

Packages using the shared test runner discover tests under `src` automatically
(`*.test.ts`, `*.spec.ts`, and their `.tsx` equivalents). Core uses this default.
A package's legacy `testGroups` pin the files their selectors name into fixed processes;
discovery groups every other test, so a new test needs no manifest edit. A test that uses `mock.module()`, directly
or through a helper, must start with the exact line `// @archon-test-isolated`;
discovery fails on a direct call without it. The line isolates only a discovered test: a file a
directory selector such as `src/` covers stays in that selector's group until the selector is
narrowed to leave it out.
Use the same directive for any other test requiring a fresh process. Unmarked tests
share one process. Run package test scripts to preserve isolation; requested selectors
retain Bun's substring-filter meaning and run only matching files, preserving the same
isolation groups. Every requested group runs, and any failed group makes the command
fail. Discovery errors stop the request before any group starts. Test flags apply to each selected group; JUnit output
is combined across groups and, from the repository root, across every started owner.
Name filters (`-t` or `--test-name-pattern`) are supported only when the request selects
one isolation group, preserving Bun's native exit result. Requests selecting multiple
groups with a name filter fail before tests load, with a diagnostic naming the groups.
Sharding (`--shard`) also requires one isolation group; splitting the shard across
groups could omit selected files. Root requests with name filters or `--shard` must
also select one test owner; multi-owner requests fail before any tests start and name
the owners. Select files from one group or run each group separately. Load and hook
failures remain failures. An unreadable or invalid private report fails its group and
contributes a runner error; later requested groups still run. Bun can omit JUnit output on successful
zero-file runs. An absent report after exit 0 emits a diagnostic and contributes no
results, preserving Bun's exit code; absence after a nonzero exit remains a runner error.
The wrapper cannot distinguish successful zero-file execution from report loss after exit 0.
Every package group writes a private JUnit report, and when a group fails the runner prints
a `✖` line per failing test from it after the group's `◀` line, or one `✖` line saying the
report names no failing test or was never written. A root-owned request with
`--reporter=junit` prints the same lines for its run. On Windows the end of Bun's console
output can be missing from the CI log; the runner's own lines arrive. A request that names
a console reporter (`--reporter=dots`) runs without the private report, because Bun keeps
only the last `--reporter`.

CI is the full validation gate. While working and before you push, run
`bun run check:changed`. It finds the packages your change touches against the merge base
with `origin/dev` (`--base <ref>` for another), adds every package that depends on them
through the manifests, type-checks those packages and the root script and pack projects the
change reaches in one `tsc -b` build, runs their `test` scripts, then lint and the ratchet.
Lint runs the `bun run lint` checks scoped to that set: the `mock.module()` check reads only
the packages in scope (and `scripts/` when root scripts are), the workflow persistence check
runs only when core, cli or server is in scope, and the other checks run whole. A change to a
lint script, the `mock.module()` baseline or a tsconfig runs every lint check whole. It prints
the packages and lint checks it ran and skipped, and `--list` prints only that. A change to
the root manifest, the lockfile, CI, shared config or a file it cannot place runs the full
local set and says why. It leaves to CI the generated files, package boundaries, format, the
installer, Windows and macOS, and couplings the manifests do not declare. For one test file,
`bun run test <path>` is enough. Keep package tests isolated through their runners.
The isolation PR lookup conformance test requires `jq` on PATH to execute the production `gh --jq` projection.

Optional `bun run validate` runs `cli-import-boundary`, `package-edges`,
`generated-files`, `type-check`, `lint`, `ratchet`,
`format`, `installer` (POSIX only), `auth-service-tests`, `package-tests`, `cli-tests`,
`core-tests`, `script-tests`, and `workflow-fixtures`.
The generated group checks the Pi vendor map, the capability matrix,
provider and chat contract schemas, and API types. Tests default to 20 seconds on every
platform. Lint runs Biome (`biome.jsonc`) after TypeScript-API checks for test-cleanup
drift, incomplete `mock.module()` factories (see [Mocking modules](#mocking-modules)), pack portability, the workflow persistence boundary, SDK type
restatements, and the operator surface check. Install the Biome
extension for in-editor lint and formatting; disable Prettier for this repository.
Formatting uses two spaces, single quotes, semicolons, a 100-column width, and LF line
endings on every OS. On Windows, `bun run format` converts CRLF working files to LF;
Git still normalizes text through the existing `.gitattributes`. `.archon/**` remains
excluded from formatting while its TypeScript scripts remain linted. Markdown and HTML
are hand-formatted. After resolving conflicts in an in-flight PR, run `bun run format`.

The ratchet (`bun run check:ratchet`) lets code grow up to a ceiling and holds what is above
it, compared with the merge base with `origin/dev` (fetch it locally; `--base <ref>` names another). A touched function is
refused when it ends above cognitive complexity 15 and scores higher than at the merge base. A
touched source file is refused when it ends above 800 lines and has more lines than at the
merge base. Test files have no line ceiling. It scores the TS/JS files
Biome lints. To land an increase above a ceiling on purpose, add a trailer to one of the
change's commits:
`Ratchet-Allow: <path>` for a file's length, `Ratchet-Allow: <path>:<function>` for a function,
using the names the failure prints.

The same command holds the docs site. An operator page may not grow above 3,000 words, nor all of
them together above 100,000 (`upgrading/`, `contributing/`, `brand/` and generated pages are
exempt); waive either with `Ratchet-Allow: <page path>` or
`Ratchet-Allow: packages/docs-web/src/content/docs`, and give the reason in that commit's message.
It also fails on an internal link to a page or heading that does not exist, which no trailer waives.

The SDK check reads exported types from installed provider SDK declarations and scans
tracked and untracked TypeScript sources outside `packages/providers/`. Import SDK
types instead of declaring copies. Independent same-name types and necessary SDK-free
boundary copies belong in `scripts/sdk-type-exceptions.ts`, one named type per entry
with a reason. Boundary entries identify the SDK module and the required relationship:
matching declared fields, an SDK subset, or a local subset. `bun run
scripts/check-sdk-type-drift.ts --write` renders one comparison per entry into
`scripts/sdk-boundary-conformance.generated.ts`, and lint fails when that file is stale.
Every type-check compiles it, with `FieldDrift` and its own cases from
`scripts/sdk-boundary-conformance.ts`; a failing matching-fields comparison names the
drifting field, and a failing subset comparison names the type.
Removed collisions must lose their ledger entries; stale entries fail lint. The generated Codex protocol
is excluded with the provider package; `generate:codex-protocol` owns it.

```bash
bun run check:changed                       # changed packages and their dependents
bun run check:changed --list                # print that scope without running it
bun run validate                            # optional local checks
bun run validate --only generated-files     # generated artifacts
bun run validate --only format              # formatting, also run by the staged-file hook
bun run validate --only workflow-fixtures   # when changing a workflow or its fixtures
```

`scripts/validate.ts` owns the check commands and CI selects them by ID.

A ready pull request runs the Linux jobs its change can affect: `static` (type-check, lint,
format, generated files, the ratchet), the Linux test jobs (`test` and
`test-scripts`, which also runs the workflow fixtures), `schema-upgrade` and `postgres-parity`. A push to `dev` or `main` runs every
job on every platform, and that run is the complete verification of a merge. On Windows a push
to `dev` runs only the Windows set (`windows-set`, see "How a test joins the Windows set"
below); a push to `main` also runs the whole suite there. Once a day a scheduled run runs, for
`dev`, the whole suite on Windows and the scheduled-only checks (the scheduled-only test files
on Linux, see "How a test joins the scheduled set" below, and the Windows schedule tick), and
no other job a change selects, when `dev` has a commit no completed scheduled run covered; a scheduled run that succeeded or failed counts, a cancelled one
does not. A failed scheduled run comments on the open issue titled "Scheduled test suite fails
on dev", or opens it, with the failed jobs and the failing tests their logs name. These jobs wait
for the push:

| Job                                                                                                    | Also runs on a pull request that changes                                                               |
| ------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------ |
| `windows-set`, `file-store-primitives-macos`                                                           | nothing narrower than the list below                                                                   |
| `test-windows`, `test-scripts-windows` (the whole suite on Windows)                                    | nothing narrower than the list below; a push runs them only on `main`, and the daily schedule on `dev` |
| `scheduled-tests` (the scheduled-only test files), `windows-schedule-tick` (the Windows schedule tick) | nothing narrower than the list below; a push runs them only on `main`, and the daily schedule on `dev` |
| `docker-build`                                                                                         | `Dockerfile`, `.dockerignore`, `docker-entrypoint.sh`, or a script the image build or its tests run    |
| `serve-binary`                                                                                         | `scripts/build-binaries.sh`, `scripts/smoke-release-binaries.ts`, or a smoke script it runs            |

A pull request runs every job, as a push does, when it changes `.github/workflows/`, the root
`package.json`, `bun.lock`, `bunfig.toml`, `scripts/validate.ts`, `scripts/repo-tests.ts` or a
script they import, or the two scripts that decide and judge the run.
`EVERY_JOB_INPUTS` and `PUSH_ONLY_MODES` in `scripts/should-run-test-suite.ts` are the
authoritative lists.

On a pull request the jobs run in stages: `static`, then the Linux tests, then Windows, macOS,
Docker, the built binaries and the scheduled-only files. A stage starts only when nothing before
it failed, so `static` failing means no test ran. Jobs inside a stage all finish. A push, the
schedule and a dispatch run every stage whatever failed.

To run what a pull request skips before it merges, for example when a change touches path
handling, process spawning or anything else that differs on Windows or macOS, start
`before-merge.yml` on the branch:

```bash
gh workflow run before-merge.yml --ref <branch>
```

That run starts the whole suite on Windows, the macOS job, `docker-build`, `serve-binary` and the
scheduled-only checks at once. It leaves out `static` and the Linux test jobs, which the pull request
runs itself, and `windows-set`, which the whole suite on Windows contains. Its checks appear on the
pull request as `Only what pull requests skip / <job>`: the change is verified when that run and the
pull request's own `Test Suite` are both green. A newer start on the branch replaces the older one.
The branch must contain `before-merge.yml`. To run every job instead, as a push to `main` does,
dispatch `test.yml` on the branch. Dispatching needs write access, and the branch must be in this
repository, so on a pull request from a fork a maintainer decides whether to push the branch
here and dispatch it. A break that only another platform shows otherwise appears in the push
run on `dev`, or, when no test in the Windows set reaches it, in the next scheduled run on `dev`,
which opens or comments on the scheduled failure issue.

A Windows schedule tick runs end to end in its own workflow, `windows-schedule-tick.yml`, on a
pull request that changes a file the tick runs through, as its `paths:` list names them, and on
dispatch. The Test Suite also runs it as `windows-schedule-tick` wherever it runs the
scheduled-only checks: daily on `dev`, on a push to `main`, on a pull request whose change runs
every job, and on a dispatch. That daily run catches a change to a
file the hand-kept `paths:` list misses, and a failure there reaches the scheduled failure issue.
It builds `archon.exe`, installs a one-node bash workflow on a timer and starts the binding one
hop further from the terminal each time, up to `schtasks /Run`; its step summary names the first hop whose run failed.

A change touching only prose or files no check reads skips the test, service and binary jobs.
`scripts/should-run-test-suite.ts` decides which files those are: Markdown and the docs site
count as prose unless a test file names the page, `isPackMarkdown` matches it (pack `commands/` and
`.shared/` documents), or `BUILD_INPUTS` lists it (bundled skills, generated docs, the docs
manifest). `markdownNamedByTests` finds the pages tests name on each run, even when the mention is
only in a comment, so a new page a test reads needs no entry. The test may name the page by its repository path, relative to the test file, or
by its path below `packages/`, below its own package, or below `packages/docs-web/src/content/docs/`.
Bare filenames such as `README.md`, and paths split at any other folder
(`join(root, 'docs', 'page.md')`), are not detected.
`INERT_PATHS`
lists the non-prose files no check reads. On a pull request, `workspaceTestInputs` in the same
file decides whether the `cli` and `packages` legs of the `test` job run: a change limited to
root `scripts/` files that no package test or CI entry point reads skips them, the
`test-scripts` job still runs, and the `test-suite` check accepts the skip because the gate
said so. A push to `dev` or `main` always runs its jobs, so a prose change's test-visible
effects are checked on `dev`. Pushes to `dev` queue: one run goes at a time, the newest push waits
behind it, and a newer push replaces the waiting one. One `dev` run can therefore verify several
merges, so a merge's result is the newest finished `dev` run whose commit contains it, not
necessarily a run of the merge commit itself.

Local validation has no fixed duration: tests and typed analysis dominate, and machine
load matters. The audit for [#3985](https://github.com/coleam00/Archon/issues/3985)
estimated the previous total at about 25 minutes under load, including fixtures and
formatting.
Each validate run prints its actual elapsed time per check. A local success does not predict service, build,
or other-platform CI results.

#### Mocking modules

`mock.module()` lasts for the whole process, and `mock.restore()` does not undo it. For a module
other tests import directly, use `spyOn()`, which `mockRestore()` does undo. Never mock one module
path in two files that share a process.

Bun merges the factory over the real module: an export the factory leaves out stays real, and runs
real code when the module gains it later. `bun run check:mock-modules`, part of lint, refuses a
factory that leaves out a value export. Mock each one, or spread the real module on purpose:

```ts
mock.module('../db/workflows', async () => ({
  ...(await import('../db/workflows')),
  getWorkflowRun: mockGetWorkflowRun,
}));
```

`scripts/mock-module-baseline.json` holds the factories that were incomplete when the check landed.
It only shrinks: after you complete one, run `bun run check:mock-modules --write`. The check reads
types, so an `as` cast can hide a missing key, and it does not see I/O outside `mock.module()`.

Every test run refuses requests to hosts other than loopback. A file that needs the network calls
`allowNetwork()` from `@archon/paths/test-utils`.

#### How a test joins the Windows set

On a push to `dev`, Windows runs only the Windows set: the test files whose leading `//`
lines include `// @archon-test-windows`. Those lines must start the file and follow one
another: a blank line, a block comment or an import before the marker hides it. When a file
has both, `// @archon-test-isolated` stays on line 1 and the Windows marker follows it;
discovery refuses the isolation directive anywhere else in those leading lines. Every other test
runs on Windows only on a push to `main`, in the daily scheduled run on `dev`, on a pull
request whose change runs every job (see `EVERY_JOB_INPUTS` above), or on a dispatch. Most of those prove nothing Linux does not, but not all: a Windows
branch in an unmarked file, such as an assertion whose expected value differs on Windows, is
not checked by a push to `dev`, only by the next scheduled run. When that branch
is what the test is about, move the case into a marked file.

Mark a file when its subject behaves differently on Windows and the test exercises the real
platform, not an injected `win32` path API or a mocked `process.platform`, which Linux proves
equally well:

- path spelling and separators that reach the file system or an operator's screen;
- starting and stopping process trees;
- file locks, renames and removal;
- shell resolution and quoting;
- or the file has caught a fault that only Windows showed.

A marked file runs every one of its tests on Windows. A case that cannot run there (a chmod
denial, a symlink Git-Bash cannot make) goes in an unmarked sibling file, not behind a
`win32` skip. A Windows-only case in a large mixed file goes the other way, into a small
marked sibling. `skipIf(process.platform !== 'win32')` for a Windows-only case is fine.

Run the set with `bun run test --windows` or `bun run validate --only windows-tests`; the
runner prints the files it selected. `scripts/package-test-groups.ts` reads the marker.

#### How a test joins the scheduled set

A test file over 10 seconds, or heavy on memory or the network, slows every `check:changed`,
every pull request and every machine that runs the suite. Most such files should be cut or
rewritten in process. When the file guards something only a real boundary proves (separate
CLI processes, real git, a real provider binary), mark it `// @archon-test-scheduled`, placed
like the Windows marker. A normal run (`bun run test`, `check:changed`, the test jobs of a pull
request or a push to `dev`) skips the marked files and prints how many it skipped. The
`scheduled-tests` job runs them on Linux in the daily scheduled run on `dev`, on a push to
`main`, on a pull request whose change runs every job, and on a dispatch; a failure there reaches the scheduled failure issue. Run the set
with `bun run test --scheduled`; it runs one file at a time. A marked file you name, `bun run test <path>`, runs as usual.

**Important:** Use `bun run test` (not `bun test` from the repo root) to avoid mock pollution across packages.

**macOS:** tests that compile a fresh binary with `bun build --compile` skip on macOS and print a line saying so. Running them locally has preceded a stuck `syspolicyd` that stalls every new process on the machine until a reboot. CI runs them on Linux and Windows. Do not compile binaries locally on macOS. A new test that compiles a binary gates itself on `skipCompiledBinaryTests()` from `@archon/paths/test-utils`. The root test runner (`scripts/repo-tests.ts`) uses the same gate: elsewhere pack tests run a CLI compiled once per run by `scripts/compile-archon.ts`, the release recipe, and on macOS they run the source CLI. One exception: the file-store lock tests compile their probe only under GitHub Actions, on every OS, and skip it everywhere else whatever `ARCHON_TEST_COMPILED_BINARIES` says. The `file-store-primitives-macos` job runs POSIX plugin cleanup, provider and chat inspection diagnostics, process-provider and Codex cleanup, the file-store group, and database-free CLI lifecycle on a disposable Mac so these behaviors and the compiled probe are also proved on macOS.

#### What `bun run validate` deliberately leaves out

These additional CI jobs need services or build environments a contributor may
not have. Run applicable service checks only against scratch databases you create and
drop; never run destructive verification against a configured live database.

| CI job                                   | Needs                                                                                                                                                                                                                         | Run it yourself                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| ---------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `schema-upgrade`                         | a scratch PostgreSQL you start; the SQLite half also reads every release tag                                                                                                                                                  | `PGHOST=<scratch host or socket dir> PGUSER=<user> bun run check:schema-upgrades` (or a `DATABASE_URL` with a host); with no server named it refuses. Then `bun run check:sqlite-vintages`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `postgres-parity`                        | a PostgreSQL service; conformance creates and drops scratch databases and requires `CREATE DATABASE` permission                                                                                                               | `ARCHON_TEST_PG_URL=postgres://… bun test packages/core/src/db/isolation-environments.live-run.postgres.integration.test.ts`, then the same for `packages/core/src/db/resource-slots.postgres.integration.test.ts`, `packages/core/src/db/provider-attempts.postgres.integration.test.ts`, `packages/core/src/db/workflows.postgres.integration.test.ts`, `packages/core/src/db/workflow-events.provider-events.postgres.integration.test.ts`, `packages/core/src/db/workflow-store.conformance.postgres.integration.test.ts`, `packages/core/src/db/state-documents.postgres.integration.test.ts`, `packages/core/src/db/codebase-rename.postgres.integration.test.ts`, and `packages/core/src/db/schema-convergence.postgres.integration.test.ts`; then `ARCHON_TEST_PG_URL=postgres://… bun run --cwd packages/core test src/db/users.postgres.integration.test.ts`, `ARCHON_TEST_PG_URL=postgres://… bun run --cwd packages/core test src/db/codebase-delete.postgres.integration.test.ts`, `ARCHON_TEST_PG_URL=postgres://… bun run --cwd packages/core test src/db/user-provider-key-store.postgres.integration.test.ts`, `ARCHON_TEST_PG_URL=postgres://… bun run --cwd packages/cli test src/commands/state-update-race.postgres.integration.spec.ts`, and `ARCHON_TEST_PG_URL=postgres://… bun run --cwd packages/server test src/auth/mcp-oauth-grants.postgres.integration.test.ts` |
| `docker-build`                           | a Docker daemon, and ~14GB of free disk for the image                                                                                                                                                                         | `docker build .`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| Linux `test` Slack conformance and smoke | compiled Slack plugin with a stubbed client for conformance, and a plain compile of the plugin for the initialization and missing-token smoke on every pull request (`serve-binary` runs the same smoke on the release build) | CI only; source conformance runs in `cd packages/chat-slack && bun run test`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `serve-binary`                           | the compiled release binaries; CI runs the build and every release smoke on Linux and Windows                                                                                                                                 | CI only; no local compilation on macOS. The smoke script also deletes a file from `node_modules`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `docs-build`                             | Node (Astro's CLI does not run under Bun); runs on the pull request paths listed in [`docs-build.yml`](.github/workflows/docs-build.yml)                                                                                      | `NODE_OPTIONS="--import=\"$PWD/packages/docs-web/tests/github-preload.mjs\"" bun run build:docs`, then `node packages/docs-web/tests/check-build.mjs` — run it when you change the docs site. The preload answers the GitHub API from a fixture, so this needs no token; a build against the live plugin catalog needs `GITHUB_TOKEN` (for example `GITHUB_TOKEN=$(gh auth token) bun run build:docs`)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `file-store-primitives-macos`            | GitHub Actions for the compiled probe, and a macOS runner for process-group and filesystem behavior; ordinary tests also run under `validate`                                                                                 | On macOS, run the test commands from this job in [`.github/workflows/test.yml`](.github/workflows/test.yml); the compiled probe skips locally                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |

The `serve-binary` CI job builds the release binaries (CLI, server and plugins) on Linux
and Windows with `scripts/build-binaries.sh`, then runs `scripts/smoke-release-binaries.ts`
against them: the one list of release smokes, from `archon version` and the missing-provider
refusal to `archon serve` against `/api/health` and the console and each provider plugin. The
release workflow runs the same script on every platform's release build, each on a runner of
that platform. These compiled checks, and the server-free bundle assertion (including a
restored-import negative proof), run in CI. Local `check:cli-import-boundary` still checks startup,
policy and definition-free workflow command import boundaries. Do not compile these binaries locally on macOS.

**Schema changes**: if you touched `migrations/000_combined.sql`, run
`PGHOST=<scratch host or socket dir> PGUSER=<user> bun run check:schema-upgrades` and
`bun run check:sqlite-vintages` yourself. The upgrade check creates and drops databases, so name a
scratch PostgreSQL you started for it. With no server named it exits before connecting, and it does
not read `DATABASE_URL` from `.env`. A statement that applies cleanly to a fresh install can
abort the whole apply on an upgrade, and nothing before that job catches it.

**Database concurrency**: to measure a change to transactions, locking or a hot store path under
many concurrent runs, run `bun --no-env-file run scripts/bench/db-concurrency.ts` before and after
it on one machine. It runs by hand only, on a scratch database it creates and removes; its header
lists the flags.

**The SDLC reference pack**: We do not accept pull requests from outside contributors
that change `.archon/workflows/sdlc-reference/`. Open an issue instead and describe the
problem or change you want the maintainers to consider. Maintainers change the
pack through pull requests that deliver an accepted issue.

#### Operator surface check

Operator operations (what an operator does to runs, items, triggers, holds, projects and
isolation) are reached only through the operator table, `operatorOperations` in
`packages/core/src/operations/operator-operations.ts`. Two guards hold that.

`scripts/check-operator-surface.ts`, in `bun run lint`, fails when:

- a CLI command, server route, the chat host or a chat tool (`packages/cli/src`,
  `packages/server/src`, `packages/core/src/orchestrator`) imports at runtime a module the
  table takes its entries from. The protected modules are the table's own imports, so a new
  entry module is protected the moment the table imports it. Type-only imports are allowed. A
  helper a surface needs from such a module (deps it builds, text it shows) moves to a sibling
  module the table does not import, as `trigger-retry.ts` and `home-backup-install.ts` did;
- a reader module imports what builds its surface's full store, or reaches a function one of
  its surface's named writers wraps other than through that writer. Each surface's reader
  modules, engine host, writers and full-store builders are one table in the check,
  `READER_SURFACES`:
  - server: routes and Web hosting (`routes/`, `adapters/web`) may not import the SQL
    composition (`SQL_COMPOSITION` in `scripts/check-workflow-persistence.ts`), directly or
    through a barrel, nor the server's operator deps (`services/operator-deps.ts`); their writes
    are `routeWriters` (`services/route-writers.ts`);
  - CLI: every module under `packages/cli/src` but its engine host may not import the SQL
    composition, the file store's host (`workflows/file-host.ts`) nor the CLI's host builder
    (`utils/workflow-host.ts`); their writes are `cliWriters` (`utils/cli-writers.ts`) and
    `cliHostWriters` (`utils/cli-host-writers.ts`);
  - chat: the orchestrator (`packages/core/src/orchestrator`) may not import the SQL
    composition or the file store's host; its writes are `chatWriters`
    (`orchestrator/chat-writers.ts`);
- the Web client calls a non-GET route, through `requestJson` or `buildApiUrl`, that no
  operator declaration generates, or spells its route or method as anything but a literal.

The reader types guard the store on the server and the CLI. Routes and Web hosting get the
workflow store and host records from `services/route-stores.ts` as `WorkflowStoreReader` and
`WorkflowHostRecordsReader`: picks of the read methods of `IWorkflowStore` and
`IWorkflowHostStore`, declared beside them. Calling a write on them fails type-check. A write a
route still makes is a named writer in `services/route-writers.ts`, called by its name. The
table's handlers keep the full store through `services/operator-deps.ts`; routes hold the table
as `OperatorRoutes` (`services/operator-routes.ts`): its HTTP routes, the Web chat dispatch and
the attention list's reads, with no store in reach. A read a route needs joins
`WorkflowStoreReadMethod` once its implementation is read and found to write nothing.
`services/route-stores.type-test.ts` fails type-check if a write becomes reachable through
either.

A CLI command holds the same readers: `createCliCommandHost` (`utils/command-host.ts`) gives it
a `CliCommandHost`, the CLI's workflow host as `CliReaders` (derived from `WorkflowHost`, with
the reader store and records) and `writers`, the host-bound `cliHostWriters`. A write it makes
without a host, such as `archon user role` or `archon ai tier set`, is one of `cliWriters`.
`utils/command-host.type-test.ts` fails type-check if a write becomes reachable through the
command host. The CLI also runs the engine in-process, and the engine needs the full store, so
the modules that run it (run start and execution, run ownership, detached runs, continuations,
waits, triggers, wake passes) and the table's own CLI path (`commands/operator-operations.ts`)
are the CLI surface's engine host in `READER_SURFACES`. They keep the full `WorkflowHost`, are
exempt from the store and writer rules, and never hand a `WorkflowHost`, a store or
`WorkflowDeps` to a command module. A route whose command runs on the engine calls an
engine-host function that builds its own host (`cliTriggerCommand`, `cliOperatorOperation`)
rather than build one itself. A module joins the engine host only when it holds the full host
because it runs the engine or is the table's path, or when it is an engine job the OS runs on a
schedule the operator set up once: the scheduled home backup (`commands/home-backup-job.ts`), which
holds no host and reaches the backup operation's code directly. That is a change to the check,
read in review. An engine-host entry whose file is gone fails the check.

The chat host holds no workflow host: it reads the database modules and writes through
`chatWriters`.

What stays around the table is on one closed list, `scripts/operator-surface-paths.ts`: each
import, writer and Web route with its reason. A writer's entry names its surface and key
(`writer cli putStateDocument`), so the same key on two surfaces is two entries. The reason is
an `OutOfScopeRule`: the operator-operations lane rule (#7511) that keeps the path off the
table, such as install configuration or chat transport. The type is the list of rules; an entry
without one does not compile. A path that is an operator operation has no rule to list it under,
so it goes onto the table: there is no temporary entry for a path still to move. To add an
out-of-scope path, add its entry with the rule that is true of it. To remove one, delete the
site and its entry in the same change: an entry whose site is gone fails the check, and so does
a site with no entry.

### Publishing the container image

The `Publish` workflow checks provenance and SBOM attestations on the pushed image
digest. Keep `provenance: mode=max` and `sbom: true` enabled.
Build arguments are published in the attestation; secrets must use `secrets:`, whose values are excluded.
To inspect them, resolve the tag to a digest first, so the image cannot change in between:

```bash
docker buildx imagetools inspect ghcr.io/coleam00/archon:latest   # copy the top-level Digest
image='ghcr.io/coleam00/archon@sha256:<digest>'
docker buildx imagetools inspect "$image" --format '{{ json .Provenance }}'
docker buildx imagetools inspect "$image" --format '{{ json .SBOM }}'
```

Both results must be non-empty for each platform, and the provenance names the release commit and
`.github/workflows/publish.yml`. The attestations are unsigned, so they do not prove the publisher.

### Commit messages

Write a concise, human-readable subject that explains the meaningful outcome:
a sentence about what is now true. A Conventional Commit prefix
(`fix(cli):`, `docs:`) is optional. Commit subjects
may become changelog entries or pull request titles, so they must make sense
without the diff.

Use plain language and the repository's exact terms. Cut filler and vague verbs.
Do not present a mechanical change as a larger outcome. Treat Git history as
evidence of valid structure, not as the writing-quality standard.

Never add AI attribution, generated-by text, robot emoji, or
`Co-Authored-By: $Agent`.

**Bad:** `refactor(cli): update trigger handling`

**Good:** `A refused run start gets the same answer from the Web UI as from the CLI`

### Pull requests

1. Create a feature branch from `dev`.
2. Keep the pull request focused on one coherent slice or concern. Split broad
   work into reviewable pull requests organized by product slices or concerns.
   Pull requests that combine too many concerns will be closed.
3. Ensure all checks pass.
4. Use the template at
   [`.github/pull_request_template.md`](./.github/pull_request_template.md).
   GitHub fills it in when you open a pull request through the Web UI. If you
   use `gh pr create`, copy the template into the body. Keep **Problem and
   outcome**, **Review guidance**, **Solution**, and **Validation**. Delete
   conditional sections that do not apply instead of filling them with "N/A".
   Bot-authored dependency pull requests (`renovate[bot]`) are exempt because
   Renovate generates the body.
5. Link the issue the pull request addresses with `Closes #<number>`,
   `Fixes #<number>`, or `Resolves #<number>` in the description. When the
   issue's dated "Current scope" ruling keeps it open after this pull request,
   link it with `Refs #<number>` instead. Pull requests without a linked issue
   will be closed.

Treat repository rules as syntax constraints, not as the writing-quality
standard. Write in plain, natural language. Use the repository's exact terms
and name concrete behavior and validation evidence. Cut filler, generic praise,
formulaic transitions, and vague claims.

#### Title

Write a concise, human-readable title that describes the meaningful outcome.
A Conventional Commit prefix is optional. Do not copy vague or
implementation-focused titles from the history.

**Bad:** `feat(core): add child run traversal and parent event aggregation`

**Good:** `Workflows can now include a child workflow in the parent run`

#### Description

Preserve the pull request template's structure and fill every applicable section
with concrete information from the issue, diff, commits, and validation
evidence. Lead with the problem and outcome, not an implementation inventory.

### Changelog entries

Writing a hand-written entry under `[Unreleased]` in `CHANGELOG.md` is optional.
At release time, the release skill keeps their substance, drafts entries
for merged PRs they do not cover, and removes duplicates.

## Code style

- Follow [`AGENTS.md`](./AGENTS.md) and
  [`.archon/engineering.md`](./.archon/engineering.md).
- TypeScript strict mode is enforced.
- Use inferred types where they are clear; annotate boundaries when needed to express a meaningful contract.
- Do not use `any` without justification.
- Follow existing patterns in the codebase.

Before proposing a major feature, read
[`.archon/direction.md`](./.archon/direction.md). Pull requests that conflict
with the documented product direction will be closed.

## Architecture

See [`.archon/architecture.md`](./.archon/architecture.md) for the package map, main flows, extension points and enforced boundaries.

## Sharing workflows

Publish a workflow pack from your own GitHub repository: add an `archon-plugin.json` with `"kind": "workflow-pack"` and users install it with `archon plugin add owner/repo[/path][@tag]`. The layout and manifest are described in [Publish a workflow pack](https://archon.diy/guides/publishing-plugins/).

### The plugin index

[archon.diy/plugins](https://archon.diy/plugins/) is rebuilt daily from public repositories with the topic `archon-plugin`, reading manifests from the default branch. An invalid manifest is skipped and named in the site build log. A GitHub API failure fails the build rather than publish a partial list; a local build can use `GITHUB_TOKEN` for a higher limit. Maintainers keep two files in `packages/docs-web/`:

- `plugin-denylist.json`: repositories (`owner/repo`) to leave out. This affects the listing only.
- `plugin-official.json`: plugin ids (`owner/repo[/path]`) that the Archon team maintains. They carry the Official tag, with or without the topic.

## Questions?

Open an [issue](https://github.com/coleam00/Archon/issues) or start a [discussion](https://github.com/coleam00/Archon/discussions).
