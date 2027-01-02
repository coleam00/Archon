## Fixtures and dry runs that execute code (issue 9090)

**What breaks.** With `exec-code: true` or `--exec-code`, `bash` and `script` steps and
`until_bash` checks now get the timeouts and the listing files of a run:

- The hidden limit of 300 seconds is gone. Code without a `timeout` that hangs now hangs
  the test.
- `on_timeout: skip` skips a timed-out step. A fixture that expected that step to fail
  now fails itself.
- A step that reads `$NODE_OUTCOMES_FILE` or `$TYPED_ARTIFACTS_FILE`, also through
  `outcomes()`, gets the real file. When an earlier node has a generated placeholder as its
  output, both paths stay empty, and a step whose text names one of them now fails.

**What to do.** Set `timeout` on a node that can hang. Change a fixture that expected
the timeout to fail the step. Write a stub for each node that the reason of a failed step names as a
generated placeholder.
