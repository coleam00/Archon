---
title: Run work in parallel with worktrees
description: How Archon gives each repository run its own git worktree, and how to inspect, provision and clean up worktrees.
category: guides
area: workflows
audience: [user]
status: current
sidebar:
  order: 2
---

A run against a repository works in its own git worktree by default: a separate checkout of the same repository on its own branch. Two runs can edit `auth.ts` at the same time without seeing each other's changes, and a run's ordinary edits stay in its worktree instead of your checkout. If you don't like the result, close the pull request.

A worktree separates checkouts. It is not an execution or security sandbox: commands a run executes can still affect files outside it. For an isolated execution environment on a folder project, see [Container isolation](/guides/container-isolation/).

## A run ends on its own branch

A run that changes its checkout must end with its worktree on the run's own branch. When it ends on another branch or a detached HEAD, as when a node ran `git checkout -b work`, the run fails with stop reason `checkout_off_branch`. Its error names the branch it should be on and the one it is on, and nothing it would hand on starts. Nothing is moved: put the work on the run's branch, switch the worktree back to it, then resume the run. A workflow with `mutates_checkout: false` is not checked, nor is a run on a copy of another run's checkout, a run on a pull request's head, or a run in place or in a container. A checkout that cannot be read at the end does not fail the run.

## Choose how a run is isolated

| Command | Behavior |
|---|---|
| `archon workflow run --workflow <name> --project <project> --message "..."` | New worktree on a generated branch |
| `archon workflow run --workflow <name> --project <project> --branch fix/login --message "..."` | Reuses a healthy Archon registration for the branch, otherwise creates or reuses a worktree at the configured target path |
| `archon workflow run --workflow <name> --project <project> --no-worktree --message "..."` | Runs in the project's registered checkout |

Use `--branch` with a descriptive name for work that changes code; it makes worktrees and pull requests easy to identify. Use `--no-worktree` only for read-only work. A workflow can pin the choice with `worktree.enabled` in its YAML. Don't start two runs on the same branch at once: one branch maps to one worktree.

A new worktree branches from the base, chosen as in [base branch precedence](/reference/cli/#base-branch-precedence), and Archon fetches that base from the remote first. A repository with no remote also gets worktrees: Archon fetches nothing and branches from a local branch, the configured base or else the branch you have checked out, and the run records which base it used. It needs at least one commit, and with nothing configured on a detached HEAD it refuses rather than guess. A repository with several remotes and no `origin` needs `worktree.remote`.

By default, worktrees live under `~/.archon/workspaces/<owner>/<repo>/worktrees/`. Set `worktree.path` in the repository's config for a repo-local location such as `.worktrees`, and add it to `.gitignore`.

With `--branch`, Archon first reuses a healthy active task worktree registered in Archon for that project and branch, even at another path. Without that registration, worktree creation can still reuse a usable checkout at the configured target path. Both reuse paths verify the checkout is on the requested branch. A different branch or detached HEAD causes a refusal that names the requested branch, actual branch, and checkout path; Archon leaves the checkout unchanged. If no healthy active task registration was reused and another path holds the branch, creation fails with `branch_checked_out`, naming the holder, whether or not it is registered in Archon. Check whether a live Archon run still needs that checkout before freeing the branch. Once it is safe, preserve its changes, then detach it with `git -C <holder-path> switch --detach` or remove it before retrying. Archon leaves that checkout untouched. [Exact-branch continuation](/reference/cli/#continuing-an-existing-estate), such as `--adopt`, can reuse a Git-registered holder at another path.

A workflow can also start a child run with its own worktree by writing `isolation: worktree` on a `workflow:` node; see [Launching a separate governed run](/reference/workflow-language/#launching-a-separate-governed-run-with-workflow). Those branches have generated names such as `archon/task-3f9a1c2b-...-child-0`. A paused or failed child run resumes in its original worktree, so leave child worktrees alone until the whole run has finished.

### Ports on the host

Runs on the host share the machine's port space. A worktree separates checkouts only: it gives a run no network of its own, and Archon reserves no port for a run. A workflow that starts a server on a fixed port, such as a dev server on 3000, collides with a parallel run doing the same. The second server fails with `EADDRINUSE`, reported as that tool's own error.

If a workflow starts a server, do one of these:

- Use a distinct port per run. Pass the port to the command that starts the server, so parallel runs never pick the same one.
- Run such work one at a time.
- Use [container isolation](/guides/container-isolation/), which runs a folder project in its own container, so its ports don't meet the host's or another run's. Repo projects can't run in a container yet; repo worktrees in containers come with the isolation contract ([issue 4640](https://github.com/coleam00/Archon/issues/4640)).

## Provision new worktrees

Prepare dependencies and generated files before agents start, in the repository's `.archon/config.yaml`:

```yaml
worktree:
  copyFiles: ['.env']
  linkFiles: ['.serena/cache']  # shared by every worktree through a symlink
  postCreate:
    - bun install --frozen-lockfile
  postCreateTimeout: 300000     # per command, in milliseconds
```

Commands run in order in the new checkout, after submodules and copied files. A command that exits nonzero, times out or cannot start stops worktree creation, and the error reports the exit code or timeout with the command's output. Both a healthy Archon-registered worktree and a usable existing checkout at the configured target path are reused without running setup again. Setup should provision the checkout, not leave a server running. Copied `.env` files are not loaded automatically. A large git-ignored cache can be linked instead of copied, but every worktree then writes the same directory; see [linked files](/reference/configuration/#worktree-linked-files-worktreelinkfiles) for the trade-off and the ignore-pattern rule. See [Configuration](/reference/configuration/) for every `worktree` option.

## Inspect and clean up

```bash
archon isolation list                         # active worktrees and containers
archon isolation cleanup --days 7             # remove eligible environments inactive 7+ days
archon isolation cleanup --days 14            # ... 14+ days
archon isolation cleanup --merged             # remove merged worktrees, and ended runs' worktrees whose commits are all on the remote
archon isolation complete --branch fix/login  # remove a branch's worktree and local branch; retain its remote branch
```

Cleanup keeps running, pending and paused runs, and worktrees with uncommitted changes (merged cleanup does not count an untouched [`copyFiles`](/reference/configuration/#worktree-file-copying-worktreecopyfiles) copy as a change). Failed runs remain protected until merged or stale cleanup settles their outcome. An open PR on the branch or a local commit keeps a worktree from merged cleanup, as does a PR lookup that fails; otherwise merged cleanup accepts base ancestry, patch equivalence, or one merged PR head covering every existing local tip (`--include-closed` also accepts covering closed PRs); stale cleanup requires inactivity past the stale window and keeps commits that exist on no remote. `--merged` and `archon isolation complete` never delete remote branches, including with `--force`, and print a note when the branch is still on the remote, because registration ownership cannot be proved after local cleanup. Enable GitHub's **Automatically delete head branches** setting for merged pull requests, or follow [manual remote branch recovery](/reference/cli/#recovering-remote-branch-cleanup). A run launched without `--branch` removes the worktree it created on its own generated branch when it completes, if the worktree is clean and Archon confirms every commit is reachable from a ref the remote advertises (a pull request's head ref counts), keeping the local and remote branch. Otherwise the worktree stays, the run's output names the path and what removing it would lose, and its terminal record keeps the reason; `--merged` removes it later once those checks hold, keeping the remote branch. A workflow launched from the Web UI gets the same per-run worktree and the same removal. A worktree created for `--branch` stays when the run ends; `--merged` or `archon isolation complete` removes it. A worktree that belongs to a chat conversation, an issue or a pull request rather than to one run also stays; `--merged`, or `archon isolation cleanup --days <n>` once it is stale, removes it. A workflow with `worktree.enabled: false` creates no worktree.

Without a server, schedule merged cleanup with [`archon isolation cleanup schedule install`](/reference/cli/#isolation-cleanup-schedule). A failed run keeps its worktree for `archon workflow resume --run <run-id>` until merged or stale cleanup removes it under the rules above. Cleanup reports the removed failed run and its settlement reason, leaving its status unchanged. After removal, resume fails because the working path no longer exists; start it again from its record with [`archon workflow restart --run <run-id>`](/reference/cli/#workflow-restart), which runs it in a new worktree. To discard it sooner, use `archon workflow abandon --run <run-id>`, which attempts worktree removal while keeping the branch. See [Cleanup rules](/reference/cli/#isolation-cleanup) for details. When abandon cannot account for the owner of a run that may use the checkout, it keeps it and names [the step that removes it](/reference/cli/#removing-a-checkout-abandon-kept).
