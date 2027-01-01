## A server or wake pass no longer resumes a run in a broken worktree (issue 9053)

**What breaks.** The server and `archon workflow wake` refuse to resume a run when git does not link
its worktree to the project's repository: the project folder moved, or the project now points at
another clone. They used to run the nodes there. `archon workflow resume` already refused. The run
stays as it was. Every refusal now has the code `checkout_unlinked` and says how to repair the link.
A paused run that a wake pass refused is in `archon workflow attention` as `unreadable`, with the
reason `checkout_unlinked`.

**What to do.** After the project folder moved, run `git worktree repair <worktree path>` in the new
folder. A due wait then continues at a later wake; resume a failed run yourself. If the project
points at another clone, move it back with `archon project move`. Or end the run with
`archon workflow abandon --run <run-id>` and start it again with
`archon workflow restart --run <run-id>`.
