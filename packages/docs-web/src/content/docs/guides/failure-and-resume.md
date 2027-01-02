---
title: When a node fails
description: Read this when a node failed, or you set retries, a budget, or what a resume runs again.
category: guides
area: workflows
audience: [user, operator]
sidebar:
  order: 18
---

When a node fails, the nodes that depend on it are skipped, other branches finish, and the run ends as `failed`. The run keeps what completed. You find the cause, fix it and resume the run, and only the unfinished part runs again.

```bash
archon workflow get <run-id>             # which node failed, why, and how to go on
archon workflow logs <run-id> --format text
archon workflow resume --run <run-id>
```

This page is about what a workflow does by itself on a failure, and what you can set. [Stop and resume](/guides/stop-and-resume/) covers runs that are stuck, cancelled or no longer wanted.

## What is beside a stop

An error can point the wrong way. So the [attention entries](/getting-started/operate/#what-an-entry-means) `stopped`, `run_failed` and `refused_start` also say what Archon recorded around them (in JSON, `facts`), and so do `workflow get` and the console's run page for a failed run:

- **What else stopped.** The failed runs and refused starts of the same project from five minutes before to five minutes after. A start refused then counts also when it was retried, withdrawn or replaced since; a failed run that was resumed no longer counts. The entry counts them, shows the nearest five with their errors, and prints the command that lists them all.
- **What came before.** The run that caused this one or its refused start: how it ended, its summary, and the inputs it handed over. An input that was handed over empty reads `(empty)`.

These are facts, not a verdict. Two stops at the same time can have two causes.

## Which failures are retried

Agent nodes retry by themselves, also inside a loop. `bash` and `script` nodes run once, because running a deploy twice can do harm.

| Kind of failure | Agent node | `bash`, `script` |
|---|---|---|
| Dropped connection, server error, timeout | 2 retries, after 3 and 6 seconds | Only with `retry:` |
| Provider rate limit or overload | At least 5 retries, over several minutes | Does not apply |
| Output does not fit `output_format` | 1 fresh try, after 3 seconds or more | Never |
| Reply cut off at the provider's output limit, with `output_format` | Only with `on_error: schema_unmet` or `all` | Does not apply |
| Exit code other than 0 | Does not apply | Only with `on_error: all` |
| Unknown error | Only with `on_error: all` | Only with `on_error: all` |
| Login, wrong setup, budget, usage limit, cancel | Never | Never |

A hung agent node counts as a timeout after 30 minutes without any sign of life. Change that with `idle_timeout`, in milliseconds.

The chat message about an agent's retry names the provider, the model and a short reason, with secrets masked. `archon workflow logs <run-id>` has the whole error of each try.

### Retry a node

```yaml
- id: fetch
  bash: curl -fsS https://example.com/data.json -o "$ARTIFACTS_DIR/data.json"
  retry:
    max_attempts: 3
    delay_ms: 5000
    on_error: all
```

| Key | What it does |
|---|---|
| `max_attempts` | Required. Retries after the first try, 1 to 5 |
| `delay_ms` | The first wait, 1000 to 60000. Doubles each time. Default 3000 |
| `on_error` | What `max_attempts` counts for: `transient`, `schema_unmet` or `all`. Each includes the one before. Leave it out for the default below |

- **Without `on_error`**, `max_attempts` counts for dropped connections, server errors, timeouts and provider limits. An agent whose output does not fit gets 1 fresh try on top of it, so `max_attempts: 1` can lead to 2 retries. `on_error: transient` turns that fresh try off. `schema_unmet` and `all` give such an output `max_attempts` retries instead.
- For a `bash` or `script` node, use `on_error: all`. Any exit code other than 0 is an unknown error, so without it only a timeout is retried.
- Set `retry:` on such a node only when running it twice is safe.
- `loop` and `workflow` nodes take no `retry:`. Put it on the nodes inside.
- An agent retry starts the node again from the beginning: it reads and does everything a second time.
- A retried `bash` or `script` node keeps the files of the try before it, also those in `$NODE_SCRATCH_DIR`. After [a resume](#what-a-resume-runs-again) that directory is empty. For an agent, see the next section.

**On Pi**, a dropped connection arrives as an unknown error, so a node that should survive one needs `on_error: all`. Pi also retries each model call itself, 3 times by default, and the two multiply. Turn Pi's own retry off with `"retry": { "enabled": false }` in `~/.pi/agent/settings.json`.

### What a retried agent finds

When only the output did not fit its format, the work is done: the checkout stays as the try left it, with its commits and files. The next try is told that the work is there and that only the answer did not fit. The rest of this section is about a try that was interrupted, except that new branches are named to the next try in both cases.

In a worktree that Archon made for the run, a retried agent node starts from the checkout the first try started from, or from what the last try with a wrong format left: the same branch, commit, and staged, unstaged and new files. What the interrupted try left is first saved on a local branch, its commits and its open edits. The next try is told the branch and decides whether to use that work. The retry message, `archon workflow logs` and the run's `node_retry_scheduled` event name it too:

```bash
git log -p archon/recovered/<run>-<node>-<id>      # look at the work
git branch -D archon/recovered/<run>-<node>-<id>   # delete it
```

Archon never pushes or deletes such a branch. It can hold files that were not committed before, so look before you push one.

A branch the interrupted try made itself stays too. In a worktree Archon made for the run and that no other run uses, the next try is told the names of the local branches that appeared since the first try started, so it can look at one before it reuses the name. Worktrees share branches and Archon cannot tell who made one, so it neither moves nor deletes them.

The checkout stays as the interrupted try left it, and the same places say why, when:

- Archon did not make the worktree for this run: a run in place, in a container, or in a worktree of an earlier run
- another step or run may work in the same folder
- a process of this or an earlier try still runs, or Archon cannot tell
- the try pushed commits, or a remote cannot be asked
- Git is in the middle of a merge or rebase, or the checkout has a changed submodule, unmerged files or a sparse checkout
- the work cannot be saved, or the checkout does not come back exactly as it was

Files that Git ignores always stay as they were left, and so does everything outside the folder, such as a comment on a pull request.

## A usage limit pauses the run

When a Claude or Codex subscription runs out and the provider says when it resets, the run does not fail. It pauses until then and runs the node again. The same happens when a rate limit outlasts the retries. `archon workflow attention` lists the run as `usage_limit`, with the time. To see past waits too, and how long they took, [list them](/reference/cost-and-tokens/#how-long-work-waited-for-a-limit).

Something must wake the run at that time: `archon serve`, or `archon workflow wake`. A command that still follows the run does it too. A run in a container fails instead of waiting.

## Cap what a run may use

```yaml
name: tidy
description: Tidy the code, with a cap
budget:
  max_work_units: 20
  max_spend_usd: 5
nodes:
  - id: tidy
    prompt: Remove dead code in the files that changed this week.
```

`max_work_units` counts each start of an agent, `bash` or `script` node, retries included. `max_spend_usd` counts what the provider says the agents cost. Set one or both. At the cap Archon starts nothing more and the run fails. Nodes that are already running finish, so the cost can go a little over.

- **A cost cap needs a provider that reports cost.** Codex does not, so a run with a Codex node is refused at the start.
- **An unknown cost fails the run.** A crash or a rate limit in the middle of an agent node is enough, or Claude continuing a session after a pause or resume. Use `max_work_units` alone if you want retries.
- **It does not work with** `loop`, `workflow:` or any `fan_out`. The workflow does not load.
- **Resuming does not raise the cap.** The run keeps its count and the cap it started with. Start a new run with a higher one.

For one Claude node, use `maxBudgetUsd` on the node.

## What a resume runs again

`archon workflow resume --run <run-id>` continues a failed run, always because you say so. It uses the workflow files, inputs and base branch the run started with. To run changed workflow files, start a new run. With `--adopt <run-id>` it continues in the failed run's checkout, so the files are there, but every node runs again.

- Nodes that completed are skipped, and their output is used again. One whose input changed runs again, and so does one you [name](#run-a-completed-node-again).
- The failed node starts over. An agent node gets a new session and repeats its reading. What must not be lost, it should write to `$ARTIFACTS_DIR` early. A node that continued the session before it by default also starts new; `context: { resume: <node> }` is [kept](/guides/sessions/).
- A `loop` goes on in the round it stopped in. If that round did not finish, all of it runs again, also the nodes that completed in it. Used rounds still count, so a loop that ran out of them [fails again](/guides/loop-nodes/#resume-a-failed-loop), unless you [run a node before it again](#run-a-completed-node-again).
- Files that nodes changed in the worktree or wrote to `$ARTIFACTS_DIR` are still there. An agent, `bash` or `script` node that runs again starts with an empty `$NODE_SCRATCH_DIR`.
- A run whose worktree git does not link to the project's repository is not resumed, and stays as it was. After the project folder moved, run `archon project move`, which [reconnects its worktrees](/reference/troubleshooting/#the-checkout-was-moved-or-deleted). If the project points at another clone, move it back to the one that owns the worktree with `archon project move`. Then resume the run, or let the next wake continue a due wait.
- A run whose AI login is missing, or whose AI configuration cannot be used, is not resumed either, and stays as it was. The refusal says what is wrong. Log in or fix it, then resume the run, or let the next wake continue a due wait.
- A run whose directory does not exist on this machine is not resumed either, and stays as it was. It may be on another machine, or on a disk that is not mounted. If a wake pass found a paused run like that, `archon workflow attention` lists it with the path. Put the directory back, and a later wake continues the run. If it is gone for good, end the run with `archon workflow abandon --run <run-id>` and start it again with `archon workflow restart --run <run-id>`.
- When a failed run cannot be resumed, `archon workflow get`, `archon workflow attention` and the run's page in the console say why and what to do instead. The page has a **Restart** button when a restart is the way on.
- A cancelled or abandoned run cannot resume. `archon workflow restart --run <run-id>` starts a new run from its record.

### Run a completed node again

A completed node can hold an answer that is out of date: it recorded that the checks were red, and they have passed since. Name it when you resume:

```bash
archon workflow resume --run <run-id> --rerun <node-id> --reason "the flaky test passed"
```

The node runs again with everything that depends on it, and every other result is kept. Repeat `--rerun` for more nodes. `--reason` is optional. `archon workflow get <run-id>` and the run's page in the console show what was asked, by whom and why. The request is recorded before anything runs, so a later resume keeps to it if this one stops early.

- You can name agent, `bash` and `script` nodes. A wait, a loop, a node inside a loop, a `workflow:` node and a `fan_out` are refused, and so is a node with a `workflow:` node or a `fan_out` after it: a resume would keep the sub-runs and items it has.
- A loop after the node starts again at round one. A wait after it asks again, also when it was answered.
- It works while the run waits for an answer. The question of a wait that does not depend on the node stays open.

`always_run: true` decides it before the run. It runs a node again on each resume. Use it when exit code 0 says nothing about what the node wrote:

```yaml
nodes:
  - id: download
    bash: ./scripts/download.sh > "$ARTIFACTS_DIR/data.json"
    always_run: true
  - id: summary
    depends_on: [download]
    prompt: Summarize $ARTIFACTS_DIR/data.json.
```

Without it, a bad file from the first try would be used in every resume. The field changes nothing in a normal run.

## A failure whose outcome is unknown

A run can stop with the reason `outcome_unknown`: a node may have written something, or not, and Archon cannot tell. An unreadable record of a node counts as one too. Nothing continues such a run by itself, and `archon workflow attention` lists it as `stopped`.

Look at what the node did, outside Archon. Then resume the run, if it can be resumed, which runs the node again, or end it with `archon workflow abandon --run <run-id>`. Abandoning also deletes uncommitted files in the run's worktree.
