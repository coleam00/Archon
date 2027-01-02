## The list of workflows shows what a start can run (issue 7905)

**What changes.** In a project that is a Git repository, `archon workflow list`, the console and
chat now show the workflows a start reads: those of the base branch as last fetched, with the
uncommitted files of the project's checkout on top. Before, they showed the checkout as it is.

- A workflow committed only on your branch no longer shows as startable. The list names it
  apart: "only on your branch; a start does not see it". In `archon workflow list --json` and
  `GET /api/workflows` it is in `notStartable`, no longer in `workflows`.
  One that does not load is there too, with its load error, no longer in `errors`.
- A workflow that differs between the two shows in the base branch's version.
- Chat in a project no longer offers the workflows that come with Archon when the project sets
  `defaults.loadDefaultWorkflows: false`.

**What to do.** Merge the workflow into the base branch. To run your branch's version before that,
use `archon workflow try --source <checkout>`, or `archon workflow run --no-worktree`, which works
in the project's own checkout. A script that reads `workflows` from the JSON and
expects such a workflow there must look in `notStartable` too.

See [which version of a file runs](/reference/workflow-language/#which-version-of-a-file-runs).
