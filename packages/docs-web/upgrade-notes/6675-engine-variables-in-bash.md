## Archon's own variables in `bash:` (issue 6675)

**What breaks.** `$ARTIFACTS_DIR`, `$DOCS_DIR`, `$BASE_BRANCH` and the other variables that
Archon sets now reach a `bash:` or `until_bash:` as environment variables. They give the exact
value, quoted or not. Before, the value was pasted into the script.

- A workflow that names one inside single quotes, or inside a heredoc with a quoted delimiter
  such as `<<'EOF'`, no longer loads. Runs that have already started can still be resumed. The
  node that is refused fails instead.
- A script that sets such a variable itself, as in `BASE_BRANCH=main`, now reads its own value.
- `\$ARTIFACTS_DIR` now stays as written.
- A `~` or `*` in `docs.path` is no longer expanded in an unquoted `$DOCS_DIR`.
- Archon now sets `DOCS_DIR` for `bash:` and `script:` nodes. It wins over a project environment
  variable with that name.
- A dry run shows the read of the variable in a bash node's text, such as
  `${BASE_BRANCH+"$BASE_BRANCH"}`, not its value. A fixture whose `resolved-text-contains`
  expects the value there now fails.

**What to do.** Run `archon validate workflows`. It names each node and line. Then:

| Where | Write |
|---|---|
| Text for bash itself | `"$ARTIFACTS_DIR"`, in double quotes |
| Text that a shell runs later, as with `trap` or `bash -c` | `'ls "${ARTIFACTS_DIR}"'`, with braces |
| Python in a quoted heredoc | `os.environ['ARTIFACTS_DIR']` |

Then run `archon workflow test`: `validate` does not find a fixture that expects a value in a bash
node's text. In such a fixture, remove that `resolved-text-contains` entry. To keep checking the
value, set `exec-code: true`, remove the node's stub, and put what the node prints under
[`outputs`](/guides/testing-workflows/#check-what-a-script-returned).

Rename a project environment variable called `DOCS_DIR` if your scripts need its value.
