## Read-only nodes that run side by side each work in a copy (issue 7041)

**What breaks.** When two or more nodes with `mutates_checkout: false` run at the same time, each now
works in its own throwaway copy of the checkout. A node that changes files fails alone. In a copy:

- installed packages, `.env` and other files that git ignores are missing unless the project's
  worktree setup puts them there, also when an earlier node of the run made them;
- an ignored file that the node writes is gone when the node ends;
- `HEAD` is detached, so a command that reads the current branch, such as `gh pr view` without a
  number, finds none.

**What to do.** List what such nodes need under `worktree.copyFiles` or `worktree.postCreate` in
`.archon/config.yaml`; see [worktree setup](/guides/worktrees/#give-a-new-worktree-what-git-does-not-have).
Write results to `$ARTIFACTS_DIR`. Name the branch or pull request in the command. To keep nodes in
the checkout itself, run them one after the other with `depends_on`, or remove
`mutates_checkout: false` from them.
