## A server or wake pass no longer resumes a run in a broken worktree (issue 9053)

**What breaks.** The server and `archon workflow wake` refuse to resume a run when git does not link
its worktree to the project's repository: the project folder moved, or the project now points at
another clone. They used to run the nodes there. `archon workflow resume` already refused. The run
stays as it was. Every refusal now has the code `checkout_unlinked` and says how to repair the link.
A paused run that a wake pass refused is in `archon workflow attention` as `unreadable`, with the
reason `checkout_unlinked`.

When git could not check the link, for example because it timed out, the code is
`checkout_unverified`: nothing needs repair, and a later wake tries again.

**What to do.** After the project folder moved, run `archon project move` with the new path, also if
you already did with an older version: it reconnects the project's worktrees. If the project points at another clone,
move it back with `archon project move`. A due wait then continues at a later wake; resume a failed
run yourself. Or end the run with `archon workflow abandon --run <run-id>` and start it again with
`archon workflow restart --run <run-id>`.
