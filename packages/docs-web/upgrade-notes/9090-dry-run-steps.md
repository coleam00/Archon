## Fixtures and dry runs that execute code (issue 9090)

**What breaks.** With `exec-code: true` or `--exec-code`, `bash` and `script` steps and
`until_bash` checks now get the timeouts and the listing files of a run:

- The hidden limit of 300 seconds is gone. Code without a `timeout` that hangs now hangs
  the test.
- `on_timeout: skip` skips a timed-out step. A fixture that expected that step to fail
  now fails itself.
- A step whose text names `$NODE_OUTCOMES_FILE` or `$TYPED_ARTIFACTS_FILE` gets the real
  file. It fails when an earlier node has a generated placeholder as its output, where it
  got an empty path before.

**What to do.** Set `timeout` on a node that can hang. Change a fixture that expected
the timeout to fail the step. Write a stub for each node that the failure message names.
