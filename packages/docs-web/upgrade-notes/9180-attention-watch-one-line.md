## `workflow attention --watch` prints one line for each change (issue 9180)

**What breaks.** Scripts that read the text of `archon workflow attention --watch`, also with
`--protocol` or `--notices`. An entry was a block with the whole question, its options and its
commands. It is now one line: what to do (`answer`, `look` or `nothing`), the ref of the entry or
the id of the run, the work item, and what it is about. Long text is cut and ends in `…`. `--json`
is unchanged, and `archon workflow attention` without `--watch` still prints entries in full.

**What to do.** Read `--watch --json` in a script. To see one entry in full, run
`archon workflow attention --ref <ref>` with the ref from its line.
