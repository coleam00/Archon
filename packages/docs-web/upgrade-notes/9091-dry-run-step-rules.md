## Fixtures and dry runs apply `retry:` and `mutates_checkout: false` (issue 9091)

**What breaks.** With `exec-code: true` or `--exec-code`, a `bash` or `script` step and an
`until_bash` check now end as they do in a run:

- A step with `retry:` runs again after a failure that its `on_error` covers, without the wait.
  A fixture that expected the first failure can now complete.
- A step with `mutates_checkout: false` fails when it changes the checkout, also when it only
  adds an untracked file.
- A step that returns an artifact pointer to a file that does not exist fails.
- An `until_bash` check that catches its timeout signal and exits with a number means "not yet".
  Before, it failed the dry run.
- The reason of some failures has the words of a run: a named script that is missing, a loop
  that ran out of rounds, and a check that timed out, was killed or could not start.

**What to do.** Change a fixture that expected the old result. Let a guarded step write to
`$NODE_SCRATCH_DIR` or `$ARTIFACTS_DIR`, or remove `mutates_checkout: false`. A script that reads
the reasons from `--json` needs the new words.
