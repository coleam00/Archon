# Land policy for Archon

A change that our checks approved and the host cleared lands without an ask when all of these hold. When any one does not, or you cannot establish it, it is an ask.

- **Checks.** Every project check at the head commit passed or was skipped by design, and the head is the commit our checks approved, or differs from it only by merges of `dev` that leave the change's own lines unchanged.
- **It merges.** It merges cleanly with the branch it targets.
- **Protected paths.** It does none of these. The first is what a maintainer decides on; the rest are where a wrong landing costs most.
  - It removes, renames or changes the meaning of something others rely on: a database column or stored JSON shape, the workflow language, the HTTP API, the script API (`archon:script`), a CLI command, flag or `--json` output, or the forge, provider or event source contract a plugin implements. Only adding a field, a column with a default or that may be empty, or a flag is not protected, when everything that worked before works the same. A new command, HTTP route, workflow-language feature, or method or required field in a contract is a new public shape, and a maintainer decides on it.
  - It deletes user data, or widens what may be deleted.
  - It changes how providers authenticate, how credentials and environment reach a run, isolation and worktree ownership, or how processes are stopped.
  - It changes the rules the factory works by here: its settings (`.archon/packs/`) and its policy (`.archon/factory/`). A run reads a policy file from the change it works on, so a change to one is judged by its own text.
  - It changes release or CI workflows.

  The size of a change is no reason to ask. Say in the summary which public fields, columns or flags a landed change added, so an operator can look at them afterwards.
- **It can be undone.** Reverting the merge puts things back.
- **Nothing is open.** Deliver ended with no ask, no disputed finding, and nothing the checks marked as not checked that the item's acceptance depends on.

## Before merging

Two changes that each passed CI can break `dev` together when one lands after the other's checks ran: the complexity ratchet overflows, one uses what the other removed, or the server no longer starts. So the tree that would land is checked before the merge, with this command, run in its root:

`bun install --frozen-lockfile && bun run check:ratchet --base "$LAND_BASE" && bun run type-check && bun run test packages/cli/src/commands/serve-source.integration.spec.ts`

The install is the tree's own: a borrowed `node_modules` links `@archon/*` to another checkout's packages. `--base` is the landing branch as fetched, so the ratchet reads the change's own commits, and their `Ratchet-Allow:` trailers, from the committed merge. The last step starts `archon serve` from the tree, on a free port with a throwaway Archon home, waits for `/api/health`, and stops it: about a second. Two changes that type-check together can still keep the server from starting, as PR 7255 and PR 7275 did on 2026-12-08.

## After landing

The macOS job and a small Windows set run on a push to `dev`, on purpose, so a change is proved there only after it lands. The full Windows test suite (`test-windows`, `test-scripts-windows`) does not run on that push: it runs once a day on `dev`, on a push to `main`, and in a change's full run. A change whose point is Windows behaviour, such as a fix for a Windows-only test failure, is therefore proved by its full run before the merge (`host.md`), not by the `dev` run after landing. When no full run passed for such a change, say in the ask that nothing has proved it yet.

- **What must hold.** The newest finished `Test Suite` push run on `dev` that contains the merge commit finishes green. That is the run at the merge commit, or at a later push when CI cancelled or replaced the run there; a cancelled or replaced run is not a failure.
- **A flake gets one look, not a rerun by you.** A failed job whose failing test the change did not touch, and that passes and fails across recent `dev` commits, is a flake: report it, do not fix it on this item.
- **The response is fix forward.** A failure this change caused starts a fix as new work on the same item. `dev` is not released, so nothing is rolled back unless an operator says so.
- **Several merges in one run.** When the failing run covers more than one landed change, ask, and name them.
