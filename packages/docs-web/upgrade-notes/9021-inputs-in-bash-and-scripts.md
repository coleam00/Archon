## `$INPUTS.<name>` in `bash:` and `script:` (issue 9021)

**What breaks.** `$INPUTS.<name>` in a `bash:` or `until_bash:` now gives the input's value.
Before, a workflow run directly got the wrong text there, without an error. These no longer
load:

- `$INPUTS.<name>` in a `script:`, inline or in a file, also when it is only in a comment.
- `$INPUTS.<name>` in a `bash:` or `until_bash:` inside single quotes, or inside a heredoc
  with a quoted delimiter such as `<<'EOF'`.
- `$INPUTS.<name>` in a `bash:` with a name that the workflow's `inputs:` does not declare.

A `bash:` node that reads `$INPUTS.<name>` now fails when that input has no value in the run.

Runs that have already started can still be resumed. The node that is refused fails instead.

**What to do.** Run `archon validate workflows`. It names each node and line, and the form to
use:

| Where | Write |
|---|---|
| `bash:`, `until_bash:` | `"$INPUTS_<NAME>"` or `"$INPUTS.<name>"`, in double quotes |
| Bun or TypeScript | `input('<name>')` from `archon:script` |
| Python | `os.environ['INPUTS_<NAME>']` |

`<NAME>` is the input's name in upper case, with `_` for `-`. For an input that may have no
value, read `"$INPUTS_<NAME>"`, which is then empty, or give the input a `default:`.
