## Worktree cleanup asks GitHub through the forge plugin (issue 8973)

**What changes.** Cleanup asks about pull requests through the forge plugin, with the
credential of the install, and no longer through `gh` and its login. A server that has only the
GitHub App starts to remove merged and old worktrees that it kept until now, possibly many in
the first pass. The server's schedule makes that pass when it starts.

`archon isolation cleanup --days <n>` (issue 8926) did not ask before, and now keeps worktrees
that it used to remove: one with an open pull request, one whose lookup failed (every GitHub
project without the plugin included), one with a commit newer than `<n>` days, and every one in
a repository with no `origin` remote and no `worktree.remote` in its config. The output gives the
reason for each.

**How to see it.** `archon isolation list` shows the worktrees. `archon plugin list` shows
whether the GitHub plugin is installed, and its version.

**What to do.**

- Before the update, finish or push the work you want to keep.
- On a release binary, install the GitHub plugin if it is missing:
  `archon plugin add coleam00/Archon/plugins/forge-github`. Without it, the worktrees of
  GitHub projects are kept. If the update of Archon did not update it, run
  `archon plugin update coleam00/Archon/plugins/forge-github`. Until then, a
  squash-merged worktree stays unless Git finds its content on the base. Docker and source installs carry the plugin.
- On GitHub Enterprise, map the host under
  [`forge.hosts`](/reference/forge/#github-enterprise-and-other-hosts), if it is not mapped yet.
  Until then its worktrees are kept.
- A `gh` login that only cleanup used is no longer needed.

**Plugin authors.** The new read `pr.of-commit` is optional, and so is the new capability
`pr.view:any-head-repo`. Released plugins keep working. On a forge whose plugin lacks the read,
only Git proves a merge, and an open pull request is found only by the name of its branch. If you compile against the contract, `headRepo` in the `head`
selector of `pr.view` is now optional: it is absent only when you declare the new capability.
See [writing a forge plugin](/contributing/writing-a-forge-plugin/#let-worktree-cleanup-recognise-merges).
