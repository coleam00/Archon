## Scripts that read why `isolation complete` refused (issue 5970)

**What breaks.** The blocker reasons `remote_branch_missing` and `remote_branch_unverified` are
gone. Work that has landed no longer blocks, also after a squash merge, and work that has not is
`unique_commits`, whose message names the commits. The new reason `landing_unverified` says that
the check could not run. `isolation complete` now fetches the remote first, so it refuses with
that reason when the remote cannot be read.

**What to do.** In a script that reads `blockers`, replace `remote_branch_missing` with
`unique_commits`, and `remote_branch_unverified` with `landing_unverified`.

**What else changes.** The cleanups judge the same way, so the first pass after the update can
remove worktrees that they kept until now: those whose squash merge has no pull request.
