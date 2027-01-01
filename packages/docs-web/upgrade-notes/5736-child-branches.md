## A child run's local branch goes when its parent completes (issue 5736)

**What breaks.** A `workflow:` step with `isolation: worktree` gives each child a branch of its
own. When the parent run completes, Archon now deletes the local branch of each completed
child whose commits are all on the remote or on the parent run's branch. It deletes the child's
worktree too, if that is still there and clean. Before, both stayed, so a script that reads a
child's local branch after the parent completed no longer finds it.

`--adopt` with the id of such a child run is refused. The refusal prints the `git branch`
command that brings the branch back.

**What to do.** Read the child's work from the parent run's branch or from the remote, or read
the local branch in a node of the parent run. Remove a loop that ran
`archon isolation complete --force` for each child after a fan-out: it can delete the only copy
of a child's commits. See [what is cleaned up](/guides/worktrees/#what-is-cleaned-up).
