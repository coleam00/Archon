## Checks of a pack folder leave out what Git ignores (issue 6306)

**What breaks.** `archon validate workflows`, `archon pack graph` and `archon pack bindings` with
`--workflow-source <pack folder>` now read only the files a run of that folder copies. In a Git
checkout that leaves out workflows, scripts, `archon-plugin.json` and `.pack/pack.yaml` that Git
ignores. An ignored workflow, manifest or declaration is a load error, and an ignored script is
missing. These checks used to pass, while the run failed. `archon update --workflow-source` runs the
same validation, so it can report this too.

**What to do.** Remove the ignore rule, or add the file with `git add -f`. When the pack folder lies
in an ignored folder of another repository, all its files are ignored: move it out, or run `git init`
in it.
