---
title: Stop, resume or restart a run
description: Read this when a run is stuck, failed or no longer wanted.
category: guides
area: cli
audience: [user, operator]
status: current
sidebar:
  order: 2
---

Seven commands act on a run that is not going the way you want. They differ in what they keep. `cancel` refuses a run that no process executes, such as most paused runs. Use `abandon` for those. Look first, then choose from the table.

```bash
archon workflow get <run-id>          # status, error, what was left behind
archon workflow attention <run-id>    # what it needs, with the exact command
archon workflow logs <run-id> --format text
```

| You want | Command | What it does |
|---|---|---|
| Continue a failed or paused run | `resume` | Skips the nodes that completed, with [a few exceptions](/guides/failure-and-resume/#what-a-resume-runs-again), and after a `pause` the rounds and items too. `--rerun <node-id>` [does one again](/guides/failure-and-resume/#run-a-completed-node-again), with what depends on it. The models and workflow files stay as they were |
| Start over | `restart` | A new run from the record: same workflow name, message and files sent with it, inputs, item and models. It is refused when those files are gone. No completed nodes. Reads the workflow files as they are now. **Every step runs again, so mail it sent or a branch it pushed goes out twice** |
| Stop for now | `pause` | Stops before the next node, round of a loop or item of a list. What is running finishes first: a round or an item with everything in it, and a sub-run, to its end. The run keeps its slot, checkout and item, and only `resume` continues it |
| End a run that a process executes | `cancel` | Stops the processes. The work of the current node is lost. The worktree stays, and its uncommitted files with it, until an `abandon`. A cleanup keeps a worktree with changed or new files. Files that git ignores, such as a copied `.env`, go with a worktree it removes. A container run loses every change not yet applied. The run cannot be resumed, only restarted |
| End a run and remove its worktree | `abandon` | Records it as cancelled. A process that still runs it on this machine is stopped first. **Uncommitted, untracked and ignored files in that worktree are deleted**, and so are the container of a container run and its changes that were not applied |
| Tell a running agent something | `steer` | Hands your message to the agent of one running step. Nothing is stopped or lost, and the agent decides what to do with it |
| Free one stuck tool call | `end-turn` | Ends the agent's turn and loses its unfinished work. The run goes on, and the node's retry decides whether it tries again |

```bash
archon workflow resume --run <run-id>
```

All seven take the full run id, not a short one. `archon workflow runs` lists it, and so does the operation `runList` for an assistant in chat or [over MCP](/guides/mcp-connector/). You can also name `--project <project> --item <key>`. If several runs match, the command refuses and lists them; `--all` acts on each, except for `restart`, `steer` and `end-turn`.

`resume` and `restart` return while the run goes on in the background. Follow it with `archon workflow wait <run-id>`.

## The agent goes the wrong way

Tell it, while it works:

```bash
archon workflow steer --run <run-id> --node <step> --message "Skip the slow suite, CI runs it."
```

`--node` is the step's name in the workflow, such as `review`, or `fix-loop.review` for a step inside the loop `fix-loop`. If no running step has that name, the refusal lists the steps that can take a message. The run must be running and the step too: a message is never kept for later. Claude and Codex take messages; Pi does not, and the command then refuses and says so. The agent reads at the top of the message that it comes from the operator of the run and is not part of its prompt, and that its last answer becomes the step's result. An agent that had already answered must therefore give its full answer again.

The command records the message, and the process that runs the run hands it over within about ten seconds. The run's page in the console and `archon workflow logs <run-id> --format text` then show who sent it, its text and what became of it. So does `archon workflow get <run-id> --json`, under `operatorMessages`; over HTTP, in chat and on MCP that read is `runGet`. The outcomes:

- **Handed to the agent** means that its session has the text. It does not say that the agent has read it or follows it. An agent in the middle of a tool call sees it after that call.
- **Not handed over** comes with the reason: the step ended first, the turn ended before the provider confirmed it, the provider refused it, or the run ended and no handover was recorded (`run_ended` in the run read). The log shows nothing for a message that the run's end left like this; the run's page and the run read do.
- A message that stays **recorded for delivery** on the run's page (`requested` in the run read) while the run has not ended was not handled. The log shows a message only once it has an outcome. Check that [the process of the run is not gone](#the-process-of-a-run-is-gone).

## The run failed

Read the error with `workflow get`, which also names how to go on. Fix the cause, then `resume`. The nodes that completed are not paid for again, except those [a resume runs again](/guides/failure-and-resume/#what-a-resume-runs-again), such as the finished nodes of a `loop` round that stopped part way.

If a completed node recorded something that has changed since, such as red checks, [name it with `--rerun`](/guides/failure-and-resume/#run-a-completed-node-again). Use `restart` instead when the workflow itself was wrong and you fixed it, or when every node must run again. A resumed run keeps the workflow files it started with, so it does not see your fix. To change an input, start a new run with `archon workflow run ... --supersedes <run-id>`. While that run waits to start or works, `archon workflow attention` does not list the failure, and the failed run's page in the console names what does the work and offers no **Resume**. Once it completes, the page says that nothing is left to do for the failure and still offers none. If it fails or is cancelled, or you withdraw it before it starts, **Resume** is back. On a page or a **Needs you** card opened before you started it, a click on **Resume** or **Restart** starts nothing while it waits or works or once it has completed, and says why. `archon workflow restart --project <project> --item <key>` starts nothing either while that run waits or works, and names it. To do the work again on purpose, name the failed run: `archon workflow resume --run <run-id>` or `archon workflow restart --run <run-id>`.

Use `restart` too when the run failed because one of its sub-runs was cancelled. A resume takes that sub-run as it ended and fails again, and `archon workflow attention` says so.

`restart` refuses three kinds of run, and the refusal says what starts the work again. The run's advice names no restart then:

- **A sub-run.** Restart its parent, or the top run when the parent is a sub-run too. If the parent is one of the two kinds below, start the parent's work again as that kind says.
- **A run on a pull request's head.** Send a new event to its binding, or make the request on the pull request again.
- **A run whose recorded workflow source cannot be read.** Start a new run with `archon workflow run --workflow <name> --project <project> --supersedes <run-id>`. It takes over the inputs. What to do about the message:
  - **It filled an input** (one with `from: message`): leave `--message` out. The new run takes over that input and gets copies of the files sent with it.
  - **It filled none:** it is not taken over. Read it with `archon workflow get <run-id> --json` and give it again with `--message <text>`. If it came with files, send it with them again in the chat instead.

A failed run on a held item or project cannot be resumed until the [hold](/guides/starts/#hold-new-work) is gone. [When a node fails](/guides/failure-and-resume/) covers retries and what counts as completed.

## The run waits for an answer

Do not cancel or abandon a run to get past a question. [Answer it](/getting-started/operate/#answer-a-question). If you have answered and nothing happens, no waker is running: start one, or run `resume` once. An answered container run always needs `resume`.

## The run seems stuck

Archon raises a `stalled` item when a tool call or background task makes no progress for 30 minutes. With a provider that can take a message in the middle of a turn, it first messages the agent, twice at most, so the agent can recover by itself.

1. Read the open call in the item. It may be a long build that is fine.
2. If one process hangs, stop that process. The tool returns an error and the agent continues with everything it has done.
3. If you know what the agent should do instead, tell it with [`archon workflow steer`](#the-agent-goes-the-wrong-way). It cannot reach a tool call that never returns.
4. If neither helps, use `archon workflow end-turn --run <run-id>`. The command only records the request. The run acts on it at its next check, if the stall is still there.

A Claude agent in a workflow that has ended its turn while only its shell commands still run is asked after about five minutes whether to stop them or go on waiting, then at growing intervals. Archon does not stop them itself.

A run paused at a usage limit is not stuck. While a [waker](/guides/starts/#who-starts-the-work) runs, it tries again by itself at the reset time. Without one, `resume` it after the reset. A container run fails at the limit instead of pausing, and [keeps its changes](/guides/container-isolation/#when-the-run-fails), so `resume` it too after the reset. To go on sooner, switch the default credential with `archon credential use`. If its worktree was removed while it waited, nothing resumes it: `archon workflow get <run-id>` then says so, and how to end it and start it again.

## The process of a run is gone

After a crash or a reboot, a run can still say `running`. Archon does not end it, because it cannot tell a dead process from a slow one on another machine.

```bash
archon workflow status --all --lost
```

`archon workflow get <run-id>` says it of one run, with the commands that are left.

Check that the recorded process is gone. Then `resume` the run to go on, or `abandon` it to give up. A run that you had cancelled can only be abandoned: a `resume` of that run drops the cancel and runs the work again. If you abandon a sub-run, its parent stays paused: resume or abandon the parent too.

If the run was in the middle of a child or a list, resume the parent. Completed items are kept. Failed items run again, and items that had not started start now. An interrupted item goes on from its first unfinished node. That node starts over, as [any interrupted node does](/guides/failure-and-resume/#what-a-resume-runs-again).

A child that you had cancelled is treated differently:

- **You cancelled the child itself.** Resuming the parent does not start it again. Once its process is gone, it is recorded as cancelled. The parent reads it so, and can fail because of it. To run its work again, `restart` the parent. A cancel recorded by an older version of Archon counts as one of the child itself.
- **You cancelled the parent, and it is not recorded as cancelled yet.** Resuming the parent takes that cancel back, and its interrupted children run again. A child that was already recorded as cancelled stays cancelled, and so does one that was paused.

A `workflow:` child whose process may still run, or ran on another machine, is not started a second time. The parent pauses on it and waits for it to end.

### The child ran on another machine

When machines share a database, only the machine that ran a child can tell whether its process is gone. The others can say when it was last seen: a process that executes a run records every minute that it is there. A child that was not seen for 5 minutes, while a paused parent waits for it, is an `owner_elsewhere` item in `archon workflow attention` on every other machine. It names both runs, the host, when the process was last seen and the last activity. The process may still run, so Archon ends nothing and starts nothing.

- **On the machine that the item names**, run `archon workflow resume --run <child>`. It is refused while the process lives. The parent goes on once the child has ended.
- **If that machine is gone for good**, run `archon workflow abandon --run <child>` here, then `archon workflow resume --run <parent>`. The parent reads the child as cancelled, and can fail because of it. If it does, `restart` it. Do not do this while the machine may still work on the child: Archon cannot stop a process there.

`archon workflow get <parent>` lists every unfinished child by its full id, with its host if that is another machine. `archon workflow resume --run <parent>` prints each child on another machine that the parent waits for, with the same commands when it was not seen for a while. `archon workflow wait <parent>` returns with the same text, and does not wait for ever. A child that is seen every minute is no item, however long it runs.

If the agent of the child had a tool call that made no progress, the child was a `stalled` item while its process was seen. Once the process is not seen, `owner_elsewhere` replaces it: nobody may be left to end that turn.

A machine with an older version of Archon does not record that its process is there. Its children are judged by their last activity instead, after 30 minutes. A long command records no activity, so such a child can be listed while it is healthy. The clocks of the machines should agree to within a minute or two.

When machines share a database, cancel a run on the machine that executes it. A cancel cannot see processes on another machine.

### The run was started on another machine

Machines that share a database do not share the files of a run. So a run goes on only on the machine that started it: in the Archon home that stored its workflow files. Wake passes on the other machines leave it alone, and a question can be answered anywhere. `archon workflow resume --run <run-id>` on another machine changes nothing and names the machine to use.

- **If that machine is gone for good**, run `archon workflow abandon --run <run-id>` on any machine. Attention on the other machines does not list such a run.
- **A run that an older version started** does not record its home. When its files are missing, it stays paused, and attention says `source_home_unknown`. Resume it on the machine that started it, or abandon it if the files are gone.

## What is left after you stop

- Ending a run frees its slot, and the next start queued behind it begins at once. To stop both, [withdraw the queued one](/guides/starts/#withdraw-a-start) first.
- Commits stay on the run's branch, after an abandon too. A generated branch without commits of its own is deleted with the worktree. The local branch of a completed child run goes too, [once its commits are held elsewhere](/guides/worktrees/#what-is-cleaned-up).
- An abandon keeps a checkout when it cannot account for every process of the run, and prints the command that removes it.
- If you ended a run on an item before it finished, the item shows as `stopped`. Start a stage on it, or close it with `archon item end`. If the run had already failed, an abandon closes its failure and leaves no entry for it.
- If Archon could not confirm that all processes of a cancelled run stopped, the run keeps its slot and checkout. See [a hold on an ended run](/guides/starts/#a-hold-on-an-ended-run).
- A start that has not become a run yet has nothing to cancel. [Withdraw it](/guides/starts/#withdraw-a-start).
