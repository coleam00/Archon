## `$INPUTS.<name>` with a name the workflow does not declare (issue 9022)

**What breaks.** A workflow with `inputs:` that reads `$INPUTS.<name>` for a name it does not
declare no longer loads. Before, only a `bash:` node was checked; anywhere else the run
failed when it reached the node. The check now covers every text of a node, such as `prompt:`,
`when:`, `with:`, `fan_out.items`, `until_bash:` and the text of a `wait:`, and the command
files the nodes use. A workflow that includes the refused one does not load either.

These names still load: the settings of the workflow's pack, a name that a `command:` node
binds with its own `with:` and reads in its command file, and any name in a workflow without
`inputs:`.

Runs that have already started can still be resumed. The node that reads the name fails.

**What to do.** Run `archon validate workflows`. It gives the node, the field and the name.
Correct the name, or declare it under `inputs:`.
