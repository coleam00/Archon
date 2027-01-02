## Scripts that read these commands without `--json` (issue 7959)

**What breaks.** These commands print text for a person. They printed their result as JSON:

- `archon project add`, `project rename`, `project move`, `project set` and `project remove`
- `archon home backup`, `home backups`, `home restore`, `home compact` and `home recreate-tables`
- `archon operator whoami`

A script that parses that output, for example with `jq`, now fails.

**What to do.** Add `--json`. It prints the same fields, with `ok: true` beside them. That
output, the refusals and the exit codes have not changed.
