## A pack's rules follow only their own pack (issue 6176)

**What changes.** A rule that `archon pack bindings` wrote now starts only after a run of that
pack. Before, it also started after a run of another pack, or of a workflow outside any pack,
when the workflow had the same name. A rule you wrote by hand still follows every run of the
workflow name.

**Who must act.** You, if the rules came from one copy of a pack and its runs start from
another copy with a different key. A pack in a project has its folder's name as key, a pack
folder given with `--workflow-source` the name in its manifest. Those rules no longer start.

**What to do.** Run `archon trigger check`. It names a rule whose workflow belongs to another
pack. It reads the copy the rule names, so if you start runs from another copy, compare the
keys too: `archon workflow runs --item <key> --json` shows each run's `pack`. Then register the
rules from the copy you run, with the same `--workflow-source` or without one, and remove the
old ones with `archon trigger remove <binding id>`.
