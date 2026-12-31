## `--limit` and input names are checked the same way everywhere (issue 8968)

**What breaks.**

- `--limit` takes a whole number in plain digits on every command. `workflow runs`,
  `workflow items` and `trigger list` used to accept `0x10`, `1e1` and a number with
  spaces around it, and now refuse them.
- An input name must start with a letter or `_`, then have only letters, digits, `_`
  and `-`. `workflow run`, `workflow try`, `runStart` over HTTP and MCP, and
  `trigger fire --inputs` now refuse any other name before they record a start. This
  includes a workflow without `inputs:`, which used to accept every name, and a repeat
  of a delivery whose first fire used such a name.

Starts that are already recorded still read and run.

**What to do.** Write the number in digits. Rename an input such as `1x` or `my.key`
where the start is made and where the workflow reads it.
