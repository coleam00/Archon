## A relative path is read from `--cwd` (issue 8967)

**What breaks.** With `--cwd`, these commands read a relative path from the directory the
shell was in. They now read it from `--cwd`, as `workflow run --config` does: `trigger fire`,
`trigger add`, `trigger schedule`, `event add`, `event source add`,
`validate workflows --workflow-source`, `pack bindings`, `pack graph`, `skill add`,
`skill export`, `update`, and `--data-file` on every command that takes it. For
`pack bindings`, `--cwd <checkout> --out <dir>` now writes under the checkout.

**What to do.** Look in your scripts for calls to these commands that have both `--cwd` and a
relative path. Make the path absolute, or relative to `--cwd`. Calls without `--cwd` do not
change, and installed timers do not either.
