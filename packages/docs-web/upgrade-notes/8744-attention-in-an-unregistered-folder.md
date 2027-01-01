## `workflow attention` outside a registered project (issue 8744)

**What breaks.** In a folder that is no registered project, `archon workflow attention` listed
only what that folder had left open, most often nothing. It now lists the whole install, and so
do `--watch`, `--notices` and `--count-by`. A script that runs there gets the entries of other
projects too, and could act on them.

A registered project, `--project`, `--all` and `--wait` are unchanged.

**How to see it.** With `--json` the answer has `scopeFallback: true`, and the text says so in
its first line. `--watch` says it on stderr, also with `--json`.

**What to do.** Run the script in the project's folder, or pass `--project <id|name|key>`. If
the folder should have a list of its own, register it: `archon project add --path <dir>`, with
`--folder` when it is no git repository.
