## The roles in `pack graph --json` (issue 6205)

**What breaks.** In `archon pack graph <pack> --json` and `GET /api/packs/{pack}/graph`, an
entry of `stages[].roles` had `role` and `fallback`. It now has `names`, the aliases in the
order the node names them, and `fallback`, which is null for a node that names only an alias.

**What to do.** Read `names` where a script read `role`. To learn the model a role runs on,
read the new `rules`: each registered rule with its stage, and for each role the provider, the
model and what set it.

**What else changes.** `unreadTriggerFiles` listed only files with `on`. It now lists every
rule file that does not read and may be about the pack: also rules without `on` and event
bindings and, in the CLI, installed timer jobs.
