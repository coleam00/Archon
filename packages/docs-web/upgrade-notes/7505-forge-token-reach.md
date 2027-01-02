## With a GitHub App, `archon forge` reaches what the project's token reaches (issue 7505)

Only for installs with a GitHub App. Others change nothing.

**What breaks.** In a repository project's run or chat that works as the App, `archon forge` now
gets its token for the repository of the call, as `git` does. A call on a repository outside the
project's reach is refused, a public one too. Reading a public repository worked before. The same
holds for what Archon reads for such a project itself, such as the pull request a run waits for.
Folder projects change nothing: there `archon forge` does not use the App.

**What to do.** List the other repositories under
[`githubApp.tokenRepositories`](/adapters/github-app-setup/#what-a-token-reaches). The refusal names
the repository and the project to list it for.
