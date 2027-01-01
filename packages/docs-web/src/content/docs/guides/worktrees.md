---
title: Where a run works
description: Read this when runs could touch the same files, several runs write into one folder, a run needs local files or a setup step, a run used an old workflow, or worktrees pile up.
category: guides
area: isolation
audience: [user]
status: current
sidebar:
  order: 4
---

A run on a repository works in its own git worktree: a separate checkout on its own branch. Several runs can change the same file without seeing each other, and your own checkout stays as it is.

A start never throws away work in a project's checkout. If you work in a clone that Archon made (a project added by address), the clone no longer follows its base branch until you push or remove that work. Each new worktree says so in a [notice](/getting-started/operate/).

A worktree separates files and nothing else. It is not a sandbox: a run can reach everything your user can. Runs also share the machine's ports, so two runs that start a server on port 3000 collide. Give each its own port.

## Choose the checkout

| Start with | The run works in |
|---|---|
| Nothing | A new worktree on a generated branch, cut from the base branch as fetched now |
| `--branch fix/login` | The worktree of that branch. It is reused if it exists, and the branch is never reset |
| `--no-worktree` | The project's registered checkout, which may not be the folder you are in. Only for work that changes no files |

A workflow can fix the choice with `worktree: { enabled: true }` or `{ enabled: false }`; the opposite flag is then an error. [Start a run](/guides/start-a-run/) covers the base branch and continuing another run's work.

Worktrees are in `~/.archon/workspaces/<owner>/<repo>/worktrees/`. To have them inside the repository, set `worktree.path: .worktrees` in `.archon/config.yaml` and add the folder to `.gitignore`.

**A run must end on the branch it started on.** If a node switched to another branch, the run fails with `checkout_off_branch`. Move the work to the run's branch, switch the worktree back to it, and resume.

If another checkout holds the branch you asked for, the run fails with `branch_checked_out` and names it. Check that no run needs that checkout, save its changes, then run `git -C <path> switch --detach`.

## Which files a run reads

This is the most common surprise. A run's **workflows, commands, scripts and `.archon/config.yaml`** come from two layers:

1. The base branch, as fetched when the run starts.
2. On top, the uncommitted files in the project's registered checkout, including untracked and ignored ones.

So:

- A workflow you edited and did not commit is used.
- **A workflow you committed on your own branch is not used** until it reaches the base branch. The start is refused if the workflow exists nowhere else, and otherwise you get the base branch's version.
- With no remote, the base is the branch you have checked out, unless `worktree.baseBranch` names another. What you committed there is used.
- A file that is uncommitted here and has also changed on the base branch refuses the start. Bring your checkout up to date, or drop your change.
- The project's **code** comes from the base branch only. Your uncommitted code is not in the worktree.
- A run copies its workflow files when it starts. Later edits reach only new runs, not a resumed one.

These runs read their files as they are on disk instead: one with `--no-worktree`, one in a folder project, and `archon workflow try --source <dir>`. Use `try` to run a workflow from a branch that is not merged.

`archon validate workflows` and `archon workflow test` read the folder you are in as it is, so they can pass on a file that a run would not use. `archon workflow dry-run` reads the two layers, with the uncommitted files of the folder you are in. It does not find a workflow that is committed only on your branch.

`archon workflow get <run-id>` prints the commit and the local files a run took its workflow from. It also prints each Archon version that ran the run.

## Give a new worktree what git does not have

A new worktree holds only tracked files. An `.env`, installed packages and caches are missing, and nothing warns about it. Set them up in the repository's `.archon/config.yaml`:

```yaml
worktree:
  copyFiles:
    - .env
    - data/fixtures/
  linkFiles:
    - .cache/models
  postCreate:
    - bun install --frozen-lockfile
```

**`copyFiles`** copies each listed file or folder from the registered checkout.

- Nothing is copied unless you list it. An entry that does not exist is skipped without a word; one that cannot be copied is named in a [notice](/getting-started/operate/) on the run, and the run goes on.
- Paths are relative to the repository root. Absolute entries (such as `/.env`) and paths outside the repository are skipped and named in a notice; `/` fails the config load.
- List the real `.env`, not `.env.example`. The example is tracked, so the worktree has it already.
- List only files that git ignores **on the base branch**. An ignore rule you have not committed is not in the worktree, so the copied `.env` shows up as a new file that an agent may commit. So does a copy of a tracked file.
- A copied `.env` is a file in the worktree. Archon does not load it into the run.
- Workflows, commands and scripts need no copy; see above.

**`linkFiles`** makes a symlink, so every worktree shares one folder. Use it for a large cache.

- All runs write to the same folder at the same time. Link only what tolerates that.
- Ignore the path without a trailing slash: `.cache/models`, not `.cache/models/`. Git sees the link as a file. The rule must be on the base branch: Archon removes a link that git does not ignore.
- A path that already exists in the worktree is not linked. The run goes on without a missing link and names it, with the reason, in a notice.
- On Windows the worktree is not created. Use `copyFiles`.

**`postCreate`** runs commands in the new worktree, in order, after the copies and links. One that fails stops the start and shows its output.

- Each has 5 minutes. `postCreateTimeout` changes that, in milliseconds.
- There is no terminal, so a command cannot ask anything.
- `.env` is not loaded. Source it in the command if you need it.
- With a GitHub App, git has no credential here. Put a step that needs GitHub in a `bash:` node.
- Do not leave a server running.
- A reused worktree is not set up again.

**The same setup runs in each copy** that Archon makes for [read-only nodes side by side](#read-only-nodes-side-by-side), so their tests can run there. There, `copyFiles` come from the run's own checkout, and a setup that fails does not stop the run: the node works in the run's checkout. A linked path is the shared original also in a copy, so a node can change it.

**Submodules** are fetched in each new worktree, and one that cannot be fetched stops the start. `initSubmodules: false` skips them.

`copyFiles`, `postCreate` and `initSubmodules` work only in the repository's file. `linkFiles` can also be in `~/.archon/config.yaml`, for every project; a project's own list replaces that one.

## Read-only nodes side by side

When every node of a layer has `mutates_checkout: false` and at least two of them run, each works in its own throwaway copy of the checkout. A node that changes its copy fails alone, also when it only adds a file. The others finish, and the checkout stays as it was.

- **The copy** has the same commit and the same staged, open and new files. `HEAD` is detached, so it has no current branch.
- **Files that git ignores are not in it**, such as installed packages and `.env`. The project's [worktree setup](#give-a-new-worktree-what-git-does-not-have) runs in each copy and puts them there.
- **The copy is removed when the node ends**, with any ignored file the node wrote. Write results to `$ARTIFACTS_DIR`.
- **It is not a sandbox.** A node that writes to the checkout by its full path fails, and so does every node of the layer that ran at that moment.

A node works in the checkout itself when:

- git cannot give the checkout's whole state, for example during an unfinished merge;
- its agent session is used outside the node: with `context: same` or `resume`, with a session that persists between runs, or when a later node resumes it;
- its copy or the setup in it failed;
- the run is in a container, or in a folder without git.

A change there fails every such node that ran at that moment. A notice on the run says which nodes share the checkout and why, except in those last two cases. To run nodes one after the other in the checkout instead, connect them with `depends_on`.

## A folder with several repositories

A platform is often one folder with many repositories in it. Register the folder as a folder project:

```bash
archon project add --path ~/platform --folder --name platform
archon workflow run --workflow map-services --project platform --message "How do the services call each other?"
```

A run then works **in the folder itself**, live, and sees every repository. Archon creates no worktree, branch or pull request there, and refuses `--branch` and `--from`. The agent does that work inside each repository, so the prompt must say so: which repository, which branch, whether to open a pull request.

The same works for a folder without git. To keep a run away from the live files until you agree, use [container isolation](/guides/container-isolation/).

For work on one service, register that repository as its own project as well. Its runs get worktrees as usual.

## Several runs in one folder

Runs that must write where people and other programs look, such as `papers/` or `customers/`, can work in the project's folder side by side. Put this at the top of the workflow:

```yaml
worktree: { enabled: false }
mutates_checkout: false
```

The second line is a [promise that nothing checks](/reference/workflow-language/#runs-that-share-a-folder). Such a run never commits or switches branch, and its scripts let only one run write a file at a time. Archon does not find a script that breaks this. Choose a way for each file:

| The file | Way |
|---|---|
| Belongs to one run | A name of its own |
| Must be made once, by whichever run is first | Create only when it is not there |
| Collects entries from many runs | Append |
| One of several that a run writes over a few nodes | A lease on a state document |
| Is read, changed and written back | `resource:` on a `workflow:` child |

**A name of its own.** Put the run's id in it:

```yaml
- id: save
  bash: mkdir -p papers && echo "text" > "papers/$WORKFLOW_ID.md"
```

**Create only when it is not there.** With `wx` the write fails when the file exists, and so does the node of the second run:

```yaml
- id: save
  runtime: bun
  script: |
    import { mkdirSync, writeFileSync } from 'node:fs';
    mkdirSync('customers', { recursive: true });
    writeFileSync('customers/acme.yaml', 'name: Acme\n', { flag: 'wx' });
```

**Append.** Use one `appendFileSync` call per entry, and never read the file and write it back. An editor that saves the whole file can still drop a line:

```yaml
- id: note
  runtime: bun
  script: |
    import { appendFileSync, mkdirSync } from 'node:fs';
    import { runId } from 'archon:script';
    mkdirSync('notes', { recursive: true });
    appendFileSync('notes/lessons.md', `- lesson of ${runId()}\n`);
```

**A lease on a state document.** The run that has the lease writes the files, and another run's `take` fails:

```yaml
- id: take
  runtime: bun
  script: |
    import { emit, refuse, state } from 'archon:script';
    const { revision } = state.get('clients/acme');
    const lease = state.put('clients/acme', 'writing', { ifRevision: revision, lease: 'take' });
    if (!lease.ok) refuse(`Another run writes for this client: ${lease.conflict}`);
    else emit({ taken: true });
- id: write
  depends_on: [take]
  bash: mkdir -p clients/acme && echo "offer" > clients/acme/offer.md
- id: give-back
  depends_on: [write]
  runtime: bun
  script: |
    import { refuse, state } from 'archon:script';
    const { revision } = state.get('clients/acme');
    const done = state.put('clients/acme', 'written', { ifRevision: revision, held: true, lease: 'release' });
    if (!done.ok) refuse(`Not saved: ${done.conflict}`);
```

A lease does not stop a writer that ignores it. A failed run keeps its lease until you resume it and it completes, or you abandon it. See [hand out work](/reference/state/#hand-out-work).

**`resource:` on a `workflow:` child.** When reading and writing must be one step, put both in a workflow of their own that holds a resource. Runs that need it wait for each other:

```yaml
name: add-row
description: Add one row to the overview
worktree: { enabled: false }
mutates_checkout: false
resource: overview
inputs: { row: { required: true } }
nodes:
  - id: rewrite
    runtime: bun
    script: |
      import { existsSync, readFileSync, writeFileSync } from 'node:fs';
      import { input } from 'archon:script';
      const old = existsSync('overview.csv') ? readFileSync('overview.csv', 'utf8') : '';
      writeFileSync('overview.csv', `${old}${input('row')}\n`);
```

The workflow that needs a row calls it:

```yaml
- id: row
  workflow: add-row
  with: { row: $WORKFLOW_ID }
```

- **Call it with `workflow:`, not `include:`.** An include [drops the `resource:`](/guides/composition/#include-a-workflow), and two runs can then lose a row.
- It orders only the runs that take the same resource, and only while the resource [admits one run at a time](/guides/starts/#limit-how-many-run-at-once), which is the default.

## What is cleaned up

| Worktree of | What happens |
|---|---|
| A completed run on its own generated branch | Removed at the end if it is clean and every commit is on the remote. Otherwise it stays, and the run says why |
| A completed [child run](/guides/composition/#which-checkout-the-child-works-in), when the run that started it completes | Removed with its local branch if it is clean and every commit is on the remote or on the branch of the run that started it. Otherwise it stays, and that run says why |
| A failed run | Stays, so that you can resume |
| `--branch`, a chat or an issue | Stays until cleanup |

A squash or a cherry-pick of a child's commits does not count: the commits themselves are then not on your run's branch, and the child stays.

A running server also cleans up on a schedule: merged worktrees, and those unused for 14 days. Without a server, `archon isolation cleanup schedule install` does the merged part. Do not install it beside a server.

By hand:

```bash
archon isolation list
archon isolation cleanup --merged             # what a merged pull request or git shows is safe
archon isolation cleanup --days 14            # unused for 14 days or more
archon isolation complete --branch fix/login  # one branch, with its local branch
```

- **Both cleanups remove at once, without a preview.** They keep changed and new files, commits that exist nowhere else, and a checkout that a live or paused run needs. Files that git ignores go with the worktree.
- **An open pull request keeps its worktree** from the server's schedule, `--merged`, `--days` and `isolation complete`. They ask the [forge plugin](/reference/forge/) that serves the host, with the credential of the install.
- When the lookup fails, they keep the worktree and say why; the schedule says it in the server's log. A GitHub project without the GitHub plugin is kept too. On another host that no plugin serves, only Git is asked, so an open pull request there keeps nothing.
- **For `--days <n>`, unused means** that the worktree is at least `<n>` days old and had no commit and no conversation in the last `<n>` days.
- **Work that has landed may go**, and `isolation complete` and the cleanups judge that the same way: a merged pull request has every commit, or the work is on the base that the worktree was cut from or on the project's base. Without a merged pull request, a squash merge is recognised by its content. That needs Git 2.38 or newer, and no later change to the same lines. When Git cannot tell, the worktree stays and the reason says why.
- An older forge plugin cannot say which pull requests contain a commit: then only Git proves a merge, and an open pull request is found only by the name of the branch. The reason names the update.
- Cleanup can remove a failed run's worktree. That run can no longer be resumed; `archon workflow restart --run <run-id>` starts it again in a new one.
- **`isolation complete --force` can delete the only copy of your commits**, because it skips the checks.
- **`archon workflow abandon --run <run-id>` deletes the uncommitted files in the run's worktree.** It keeps branches that have commits.
- Do not commit in a worktree while cleanup runs.
- Remote branches are never deleted. Turn on "Automatically delete head branches" in the GitHub repository.
- When a project's folder is gone, its records stay, because the disk may only be unmounted. `--merged --release-gone` removes them, **and everything left in that project's worktrees, uncommitted files included**. `archon project remove` removes the records with the project, and keeps and names the worktree folders.
