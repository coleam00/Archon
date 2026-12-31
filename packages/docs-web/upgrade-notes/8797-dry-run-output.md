## Scripts that read `workflow dry-run --exec-code --json` (pull request 8797)

**What breaks.** The trace now shows `[REDACTED]` for each secret Archon knows, as a
real run's transcript does. Every variable stored for the project counts as one,
also a short value such as `1`. A script that reads such a value from a node's
`output`, an option's `id` or the `summary` no longer finds it. In the reason of a
failure, a secret shorter than 8 characters, or only a part of a secret, can still
show, so do not treat a saved trace as free of secrets.

**What to do.** Make the check inside the workflow: a later node still receives the
output as the code wrote it. A dry run without `--exec-code` is unchanged.
