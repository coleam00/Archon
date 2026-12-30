# Land policy for Archon

A change that our checks approved and the host cleared lands without an ask when all of these hold. When any one does not, or you cannot establish it, it is an ask.

- **Checks.** Every project check at the head commit passed or was skipped by design, and the head is the commit our checks approved, or differs from it only by merges of `dev` that leave the change's own lines unchanged.
- **It merges.** It merges cleanly with the branch it targets.
- **Size and reach.** Small enough that one reader can hold the whole change, and it touches one concern. Judge it by what the change does and how many places it reaches, not by a line count. From changes that landed here:
  - Small: one condition fixed in one Console component, with its tests (PR 6485). One more place a resolver looks, plus the docs pages that name the lookup order (PR 6531). A helper applied at eight call sites with their tests.
  - Not small: a shim placed on the PATH of four node kinds across three providers (PR 6532, 24 files). A change to how runs are admitted, however few lines.
- **Protected paths.** It does not change any of these. The first five are the contracts a maintainer decides on; the rest are where a wrong landing costs most.
  - the database schema, or any stored JSON shape;
  - a public shape of the workflow language;
  - the HTTP API (routes or the OpenAPI schemas) or the script API (`archon:script`);
  - a CLI `--json` output, or a CLI flag's meaning;
  - the forge or provider contract a plugin implements;
  - how providers authenticate, or how credentials and environment reach a run;
  - isolation and worktree ownership, and how processes are stopped;
  - the rules the factory works by here: its settings (`.archon/packs/`) and its policy (`.archon/factory/`). A run reads a policy file from the change it works on, so a change to one is judged by its own text;
  - release and CI workflows.
- **It can be undone.** Reverting the merge puts things back.
- **Nothing is open.** Deliver ended with no ask, no disputed finding, and nothing the checks marked as not checked that the item's acceptance depends on.

## Before merging

Two changes that each passed CI can break `dev` together when one lands after the other's checks ran: the complexity ratchet overflows, one uses what the other removed, or the server no longer starts. So the tree that would land is checked before the merge, with this command, run in its root:

`bun install --frozen-lockfile && bun run check:ratchet --base "$LAND_BASE" && bun run type-check && bun run test packages/cli/src/commands/serve-source.integration.spec.ts`

The install is the tree's own: a borrowed `node_modules` links `@archon/*` to another checkout's packages. `--base` is the landing branch as fetched, so the ratchet reads the change's own commits, and their `Ratchet-Allow:` trailers, from the committed merge. The last step starts `archon serve` from the tree, on a free port with a throwaway Archon home, waits for `/api/health`, and stops it: about a second. Two changes that type-check together can still keep the server from starting, as PR 7255 and PR 7275 did on 2026-12-08.

## After landing

The macOS job and a small Windows set run on a push to `dev`, on purpose, so a change is proved there only after it lands. The full Windows test suite (`test-windows`, `test-scripts-windows`) does not run on that push: it runs once a day on `dev`, on a push to `main`, and when someone dispatches the test workflow. `gh workflow run test.yml --ref <branch> -f only-what-pull-requests-skip=true` runs it, and the other jobs a pull request skips, before the merge. So a change whose point is Windows behaviour, such as a fix for a Windows-only test failure, is not proved by the `dev` run after landing. Say so in the ask, and name the dispatch as what proves it.

- **What must hold.** The newest finished `Test Suite` push run on `dev` that contains the merge commit finishes green. That is the run at the merge commit, or at a later push when CI cancelled or replaced the run there; a cancelled or replaced run is not a failure.
- **A flake gets one look, not a rerun by you.** A failed job whose failing test the change did not touch, and that passes and fails across recent `dev` commits, is a flake: report it, do not fix it on this item.
- **The response is fix forward.** A failure this change caused starts a fix as new work on the same item. `dev` is not released, so nothing is rolled back unless an operator says so.
- **Several merges in one run.** When the failing run covers more than one landed change, ask, and name them.
