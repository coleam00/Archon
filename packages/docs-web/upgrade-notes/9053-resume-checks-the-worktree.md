## A server or wake pass no longer resumes a run in a broken worktree (issue 9053)

**What breaks.** The server and `archon workflow wake` refuse to resume a run when git no longer
ties its worktree to the project's repository: the project folder moved, or the project now points
at another clone. They used to run the nodes there. `archon workflow resume` already refused. The
run stays as it was, and the refusal gives git's reason.

**What to do.** After the project folder moved, run `git worktree repair <worktree path>` in the new
folder. A due wait then continues at its next wake; resume a failed run yourself. If the project
points at another clone, move it back with `archon project move`, or start the run again with
`archon workflow restart --run <run-id>`.
