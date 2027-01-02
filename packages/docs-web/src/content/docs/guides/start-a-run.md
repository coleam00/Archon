---
title: Start a run
description: Read this when you start work and must choose its branch, base, models or inputs.
category: guides
area: cli
audience: [user, operator]
status: current
sidebar:
  order: 1
---

`archon workflow run` starts a workflow in a registered project. Archon records the start, waits for a free slot if it needs one, and runs it in a background process on this machine. Closing your terminal does not stop it.

```bash
archon workflow run --workflow review --project my-app \
  --message "Review the change on branch fix-login" --no-follow --json
```

Keep the `startId` it prints: the run has the same id. Under a [hold](/guides/starts/#hold-new-work) the start waits and `runId` is null, but `startId` is already there. `archon workflow get <start-id>` says what it waits for, and `archon start withdraw --start <start-id>` drops it. Otherwise wait for the run:

```bash
archon workflow wait <start-id>
```

Without `--no-follow`, the command prints the run's progress until it ends or asks something. Ctrl-C stops only the printing. Do not put a shell `timeout` around a run: it also stops only the follower.

`wait` returns when the run ends, asks a question, has a stalled tool call or loses its process, and says which on stdout. With no `--timeout` it waits as long as it takes. To follow many runs at once, use [one watcher](/getting-started/operate/#stream-the-queue) in place of a `wait` for each.

A completed run is a success to the exit code, even if the workflow judged its own work as failed. Read the outcome with `archon workflow get <run-id>`.

## Before you start: is the brief good enough?

A run cannot recover from something nobody told it. It will answer the wrong question with confidence, and you pay for it. Check that the issue, message or document that the run reads names the problem, why it is worth solving, why now, the outcome you want, what must stay true, and how someone can tell that it is done. If one is missing, fix the text first. The [quick start](/getting-started/quick-start/#the-input-is-the-contract) explains each.

## Find the workflow and its inputs

```bash
archon project list                  # names and ids for --project
archon workflow list                 # run this in the project's folder
archon workflow list review --full   # one workflow's full description
```

The name must match exactly, upper and lower case included. `--project` takes an id, a name or a key. It decides where the run works, not the folder you are in.

`--message` is the free text the workflow reads as `$ARGUMENTS`. A workflow can also declare named inputs:

```bash
archon workflow run --workflow report --project my-app \
  --input week=2026-W40 --input-file notes=notes.md
```

A workflow can also [require the message](/reference/workflow-language/#require-a-message); `archon workflow list` then shows `Message (required)`. A missing required input or message, or an input the workflow does not declare, refuses the start before anything runs. Use `--input-file` for long text. A single argument over 128 KiB fails on Linux, and arguments show in process lists. To avoid shell quoting altogether, pass the whole input as JSON with `--data-file`.

## What the run works on

By default a run gets its own git worktree on a new branch, so it does not touch your checkout.

**Your commits may not be in it.** The worktree starts from the base branch as it is on the remote now. Workflows and `.archon/config.yaml` are read from there too, with the uncommitted files of the project's checkout on top. A commit that is only on another local branch is not seen. [Which files a run reads](/guides/worktrees/#which-files-a-run-reads) has the rest.

| You want | Pass |
|---|---|
| Continue on an existing branch, or choose the name of the new one | `--branch <name>` |
| Another base: start from it, and propose the change against it | `--base <branch>` |
| Start from another commit, with the same pull request target | `--from <ref>` |
| Work in the project's own checkout | `--no-worktree` |
| Continue in the checkout of an ended run | `--adopt <run-id>` |
| Replace an ended run, with a fresh checkout | `--supersedes <run-id>` |
| Run a folder project in a container | `--container` |

- `--branch` never resets a branch that exists. It is refused when another path has the branch checked out.
- `--base` must exist on the remote.
- `--from` must name a commit or branch that the project's checkout has. Otherwise the start is refused.
- `--no-worktree` uses the checkout the project is registered with, not your folder. It takes no `--branch`, `--base` or `--from`.
- To correct work an earlier run began, such as a failing check or a review finding on its pull request, use `--adopt`. It keeps that run's branch and base, so it takes no `--branch`, `--base`, `--from`, `--no-worktree` or `--container`. It also keeps the models of the earlier run. `--supersedes` for the same workflow takes over its inputs, and any `--input` you pass replaces that one. Inputs filled from the item (`result_of`, `history_of`) are read again.

Without `--base`, the base is the first of these that is set: the item's landing branch, `worktree.baseBranch` in the project's `.archon/config.yaml`, the branch stored with the project, the default branch of the remote. When the remote names no default branch, the start is refused.

[Worktrees](/guides/worktrees/) covers cleanup, local files and several runs at once.

## Put the run on an item

`--item <key>` puts the run on an [item](/guides/items-and-stages/), such as `issue-42`. Rules can then start the next stage when it ends. Only one run of a workflow works on an item at a time, so a second start waits.

## Choose models and settings for one run

```bash
archon workflow run --workflow build --project my-app --model large=codex/gpt-6.1-sol
archon workflow run --workflow build --project my-app --config fast.yaml --item issue-42
```

- `--model <tier|@alias>=<provider>/<model>` rebinds a tier (`small`, `medium`, `large`) or an alias (`@name`) for this run. It does not change a node that names a model itself.
- `--config` adds a config file on top of the normal settings. On an item it also becomes the config of every later start on that item. Change it again with `archon workflow config`.

A run keeps the models and the workflow files it started with, also when you resume it. An edit to a workflow needs a new run.

## Try a workflow that is not on the base branch

```bash
archon workflow try --workflow my-draft --project my-app --source ../my-app-draft
```

`try` reads the workflow from the folder you name, as it is on disk, and works on the project as `run` does. It is a real run and spends real money. To check a workflow without spending, see [testing workflows](/guides/testing-workflows/).

## When the start waits or is refused

A start waits when its slot is full, when another run has the item or the checkout, or when it would begin a new item on a resource whose [items limit](/reference/capacity/#limit-the-items-in-work) is reached. It already has the id its run will have: `archon workflow get <id>` says what it waits for, and `archon start withdraw --start <id>` drops it. Pass `--no-queue` to refuse instead of waiting; the refusal says what the start would have waited for.

A refusal says why. With `--json`, branch on `refusal.code`, not on the message. `archon workflow run --help` lists the exit codes. While the command follows its start, exit 2 means that the start ended without a run, with the reason on stderr; exit 1 means that the run failed or the command did. [Starts](/guides/starts/) covers holds, capacity and refused starts.

## Start a workflow from a workflow

Use a `workflow:` node, not a shell node that calls `archon workflow run`. When a run started that way needs the checkout, the resource, the item, the only place in the run limit (`concurrency.runs`) or every place in an items limit (`concurrency.items`) that its caller's run holds, it can start only after that run has ended. The command would wait for that forever, so it ends the start, prints the reason and exits 2. It checks the calling run and the runs that one is a sub-run of, not a run whose node only follows the calling run: such a chain can still wait forever. With `--no-follow` the start is recorded, and runs once the caller's run has ended. See [composition](/guides/composition/).

Next: [watch runs and answer their questions](/getting-started/operate/).
