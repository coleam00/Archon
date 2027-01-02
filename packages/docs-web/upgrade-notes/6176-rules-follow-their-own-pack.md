## A pack's rules follow only their own pack (issue 6176)

**What changes.** A rule that `archon pack bindings` wrote now starts only after a run of that
pack. Before, it also started after a run of another pack, or of a workflow outside any pack,
when the workflow had the same name. A rule you wrote by hand still follows every run of the
workflow name.

**Who must act.** You, in either of these cases. The pack's rules then no longer start, and an
item stops after that stage.

- **You replaced one workflow of a bundled pack with a single file** in `.archon/workflows/` or
  `~/.archon/workflows/`. That file belongs to no pack.
- **The rules came from one copy of a pack and its runs start from another copy** with a
  different key. A pack in a project has its folder's name as key, a pack folder given with
  `--workflow-source` the name in its manifest.

**What to do.** Run `archon trigger check`. It names each rule whose workflow belongs to another
pack or to none.

- **For a single file,** do not register the rules again: the file has no pack to register. Take
  the whole pack folder from Archon's repository at your version, put it in `.archon/workflows/`
  under the same folder name, such as `sdlc-reference`, make your change there, and delete the
  single file. The rules then work as they are. To keep the single file instead, copy each rule
  file the check names, delete `pack` from the copy, and run `archon trigger add <copy>`.
- **For two copies,** the check reads the copy the rule names, so if you start runs from another
  one, compare the keys too: `archon item get --project <project> --item <key> --json` shows
  each run's `pack`.
  Then register the rules from the copy you run, with the same `--workflow-source` or without
  one, and remove the old ones with `archon trigger remove <binding id>`.
