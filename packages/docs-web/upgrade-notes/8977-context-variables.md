## Workflows that name `$CONTEXT` are refused (issue 8977)

**What breaks.**

- `$CONTEXT`, `$EXTERNAL_CONTEXT` and `$ISSUE_CONTEXT` are gone. A workflow or
  command file that names one in a text Archon fills, such as a prompt, no longer
  loads. The text had been empty since 2026-12-09, without a warning.
- Archon no longer adds issue or pull request text to the end of a prompt.
- `bash:` and `script:` nodes no longer get the environment variables `CONTEXT`,
  `EXTERNAL_CONTEXT` and `ISSUE_CONTEXT`. A script under `set -u` that reads one
  without setting it now fails.

Runs that have already started can still be resumed. But such a run fails when it
reaches a child workflow it has not started yet and that child names one of the
three. Correct the child's file in the run's own worktree, or in the project folder
when the run has no worktree, and resume the run. For this correction, take the name
out of the child's prompt, or give the new input a default, such as
`issue: { default: "" }` or the issue text. A required input fails again: the run
keeps the parent definition it started with, which cannot pass a new input.

**What to do.** Run `archon validate workflows`. In each workflow it names, declare
an input and use that. It does not check `bash:` or `until_bash:`, so search
those yourself.

Before:

```yaml
name: fix
description: Fix the reported problem
nodes:
  - id: fix
    prompt: "Fix this: $CONTEXT"
```

After:

```yaml
name: fix
description: Fix the reported problem
inputs:
  issue: { required: true, description: The issue text }
nodes:
  - id: fix
    prompt: "Fix this: $INPUTS.issue"
```

Start it with the text:

```bash
archon workflow run --workflow fix --project my-app --input issue="The login page is blank"
```

For a long text, use `--input-file issue=issue.md`. A `bash:` node reads the input as
`"$INPUTS_ISSUE"`.
