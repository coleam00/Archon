---
title: DX Quirks
description: Known development experience quirks and workarounds when working on the Archon codebase.
category: contributing
audience: [developer]
status: current
sidebar:
  order: 6
---

Development experience notes and workarounds.

## Bun Log Elision

When running `bun dev` from the repo root, Bun's `--filter` truncates logs:

```
@archon/server dev $ bun --watch src/index.ts
│ [129 lines elided]
│ [Hono] Server listening on port 3090
└─ Running...
```

**To see full logs**, run directly from the server package:

```bash
cd packages/server && bun --watch src/index.ts
```

Or:

```bash
bun --cwd packages/server run dev
```

Note: The root `bun dev` uses `--filter` to fix hot reload path issues, but this comes with log condensing.

## `mock.module()` merges over the real module

Bun merges a `mock.module()` factory over the real module: an export the factory leaves out keeps its real implementation. When a mocked module gains an export, every factory that does not list it starts running real code (a database, the network, the filesystem) while its tests still pass, often until a 5-second timeout.

`bun run check:mock-modules` (part of `bun run lint`, so it runs in CI) fails on every factory that leaves out a value export of the module it mocks, naming the file, line, specifier and missing names. Mock each missing export, or spread the real module to keep the rest real on purpose:

```ts
mock.module('../db/workflows', async () => ({
  ...(await import('../db/workflows')),
  getWorkflowRun: mockGetWorkflowRun,
}));
```

A spreading factory provides every export, including ones the module gains later; that is the author's declaration. Where test files share a process (packages other than `@archon/core`, unless the file has its own group), the `import()` can return a module an earlier file already mocked.

Factories that were incomplete when the check landed are grandfathered in `scripts/mock-module-baseline.json`. A grandfathered site may omit only the exports its module's grandfathered sites omitted then, so a new export still fails at every one of them. The baseline only shrinks: after completing a factory, run `bun run check:mock-modules --write`. `bun run check:ratchet` refuses entries the baseline gains unless a commit in the change carries `Ratchet-Allow: scripts/mock-module-baseline.json`.

What the check does not prove:

- It reads factory keys from the factory's type, so an `as` cast can misstate them.
- It checks only literal specifiers, and refuses a non-literal one.
- It refuses a module TypeScript cannot read (no type declarations, or a path that does not resolve) unless the site is grandfathered.
- A grandfathered factory can drop a key that another grandfathered site of the same module already omits.
- It says nothing about a client a test never stubbed, or about I/O outside `mock.module()`. Two guards cover part of that. Every test run refuses requests to hosts other than loopback, in the test process and in each Bun child that inherits its environment (`packages/paths/src/network-guard.ts`); a child started with an environment of its own that leaves out `BUN_OPTIONS` and `ARCHON_TEST_NETWORK` is not guarded, and neither is a native program other than Codex. A file that needs the network calls `allowNetwork()` from `@archon/paths/test-utils`. The adapters package also preloads `no-archon-home-writes`, which applies only when its tests run from `packages/adapters`, because Bun reads `bunfig.toml` only from the working directory. Each guard's header lists its limits.
- It runs in validate and CI, not inside `bun test`.

## `mock.module()` Pollution

Bun's `mock.module()` is process-global and irreversible — `mock.restore()` does NOT undo it.

- Never add `afterAll(() => mock.restore())` for `mock.module()` cleanup — it has no effect
- Use `spyOn()` for internal modules that other test files import directly (e.g., `spyOn(git, 'checkout')`) — `spy.mockRestore()` DOES work for spies
- Never `mock.module()` a module path that another test file also `mock.module()`s with a different implementation
- When adding a new test file with `mock.module()`, make its first line exactly `// @archon-test-isolated`. A package discovers the tests no `testGroups` selector names: a marked file runs in its own process, and discovery fails on a file that calls `mock.module()` without the marker. A file that mocks through a helper needs the marker too; discovery cannot see that call
- `testGroups` in a package's `package.json` pin the files their selectors name into fixed processes, and the marker does not change that. A selector is a substring match, so a directory selector such as `src/` covers every new file under it. In those packages a new mocking test shares that group's process until the selector is narrowed to leave it out; a second entry naming the file does not help, because the directory group still runs it. A test no selector names needs no entry
- A test file whose subject differs on Windows carries `// @archon-test-windows` among the consecutive `//` lines that start the file, before any blank line, block comment or import (below `// @archon-test-isolated` when both apply). CI runs only those files on Windows for a push to `dev`: `bun run test --windows` runs the same set locally. CONTRIBUTING.md says when a file joins the set
- A test file marked `// @archon-test-scheduled`, placed the same way, is skipped by a run without arguments (`bun run test`, `check:changed`, pull request and `dev` push CI), which prints how many it skipped. CI's daily scheduled run on `dev` runs it, `bun run test --scheduled` runs the set locally, and naming the file runs it as usual. CONTRIBUTING.md says when a file joins the set
- A package's `testConcurrency` in `package.json` runs that many `testGroups` at once, each still in its own process; leave it out to run groups one at a time
- Full package runs start groups slowest first, by the times in `scripts/test-weights.json`. Requested runs start groups in resolver order. CI splits slow shards into parts with `ARCHON_TEST_PART=<index>/<count>`, using the same times; `ARCHON_TEST_PART=1/2 bun run test` in a package runs that part locally. A new group with no recorded time counts as one second, so refresh the file with `bun scripts/update-test-weights.ts <run-id>` when one part of a shard finishes well after its sibling

## Worktree Port Allocation

Worktrees auto-allocate ports (3190–4089 range, hash-based on path). Same worktree always gets same port.

- Main repo defaults to 3090
- Override: `PORT=4000 bun dev`
- Same worktree always gets same port (deterministic)
- If that port is already taken — another worktree hashed to it, or any unrelated
  process holds it — the server takes the next free port in the range and logs
  `worktree_port_reallocated` with both the port it wanted and the one it got.
  The root `bun dev` launcher passes that selected port to both the server and Web
  client, so the Vite proxy, SSE streams included, uses the endpoint the server binds. It
  returns to the hashed port once that frees up.
- `PORT` is never moved: an explicit override binds where you said, or fails.

## `bun run test` vs `bun test`

**NEVER run `bun test` from the repo root** — it discovers all test files across all packages and runs them in one process, causing ~135 mock pollution failures.

Always use `bun run test`, which runs each package's own grouped suite for isolation.

### Running one test

`bun run test <path>` runs that path.

```bash
bun run test packages/paths/src/skills.test.ts   # from the repo root
cd packages/paths && bun run test src/skills.test.ts
```

From the repo root, a test selector under `packages/<name>/`, `scripts/` or
`.archon/workflows/` chooses the working directory. Option values stay unchanged, even
when they look like test paths. Paths naming several packages run one package at a time
and stop at the first failed package. An argument that names no owner fails instead of
running the suite.

Within a package, substring selectors expand to matching files and retain the package's
isolation groups. Every selected group runs, even after another group fails; the command
returns nonzero if any group fails. A full run without arguments still stops admitting
groups after a failure. Discovery errors stop the request before any group starts.

Test options are forwarded to each group. Name filters (`-t` or `--test-name-pattern`)
are supported only when the request selects one isolation group, preserving Bun's native
exit result. Requests selecting multiple groups with a name filter fail before tests load,
with a diagnostic naming the groups. Root name-filter requests must also select one
test owner; multi-owner requests fail before any tests start and name the owners.
Sharding (`--shard`) also requires one isolation group and one root test owner, so Bun
applies the shard to the complete selected inventory. Select files from one group or
run each group separately. Load and hook failures still return nonzero. An explicit
`--reporter=junit --reporter-outfile <path>` receives one combined report containing all
started groups and repository-root owners, including their failures and aggregate counts. Each failed child also
contributes a process error because Bun can omit load failures from its JUnit output;
the child output contains the diagnostics.
An unreadable or invalid private report fails its group and contributes a runner error
without preventing later requested groups from running. Bun can omit JUnit output on
successful zero-file runs. An absent report after exit 0 emits a diagnostic and contributes
no results, preserving Bun's exit code; absence after a nonzero exit remains a runner error.
The wrapper cannot distinguish successful zero-file execution from report loss after exit 0.
Every package group writes a private JUnit report, and when a group fails the runner prints
a `✖` line per failing test from it after the group's `◀` line, or one `✖` line saying the
report names no failing test or was never written. A root-owned request with
`--reporter=junit` prints the same lines for its run. On Windows the end of Bun's console
output can be missing from the CI log; the runner's own lines arrive. A request that names
a console reporter (`--reporter=dots`) runs without the private report, because Bun keeps
only the last `--reporter`.
