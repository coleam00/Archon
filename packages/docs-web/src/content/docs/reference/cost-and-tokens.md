---
title: Cost and tokens
description: Read this when you read what a run cost, how many tokens it used, or how long work waited for a provider's limit.
category: reference
area: workflows
audience: [user, operator]
sidebar:
  order: 16
---

Archon records what the provider reports for each agent node, and adds it up for the run. It never estimates. So a number can be missing, and a missing number is not zero.

## What a run cost

```bash
archon workflow get <run-id>
```

```text
Usage: cost $0.024 (partial; 1/2 AI nodes recorded), input tokens 8420 (complete; 2/2 AI nodes recorded), output tokens 2180 (complete; 2/2 AI nodes recorded).
  review: cost not recorded (unsupported)
```

This is the total, with the runs that `workflow:` nodes started. Cost and tokens each have a state:

| State | What the number is |
|---|---|
| `complete` | Every agent node that ran reported it |
| `partial` | A floor: some node reported nothing, or only a part. The real number is higher. The lines below name the node and the reason |
| `unknown` | Archon cannot say. Do not read it as zero |
| `not_applicable` | No agent ran |

`archon workflow get <run-id> --json` has the same under `spend`: `usd`, `inputTokens` and `outputTokens`, and `coverage` with the state and gaps of each. A number that is not known is `null`.

**Read the run's total. Do not add up rows.** The row of a loop or a fan-out repeats what the rows inside it say, so a plain sum counts it twice.

### While the run is going

A run that has not ended shows what it has recorded so far, child runs included. The state is `partial`, or `unknown` while nothing is recorded, and never `complete`. A node that is still working counts only with what it has recorded, and a plain `loop:` records its rounds when it ends. A run that is cancelled, abandoned or stopped by a signal keeps what it had recorded, child runs included. When that could not be read, its number is `unknown`.

So a node can report the cost of its own run. Put it after the last agent:

```yaml
name: change-with-cost
description: Make a change and report what it cost
nodes:
  - id: change
    prompt: $ARGUMENTS
  - id: cost
    depends_on: [change]
    bash: archon workflow get "$WORKFLOW_ID" --json | jq '.spend.usd'
```

It prints `null` when no cost is known. A dry run cannot test this node, because there is no run to read, and a container run cannot use it.

## What many runs cost

- **One item:** `archon workflow runs --item <key>` prints the total of its runs.
- **A project's items over a week:** `archon workflow items --since 7d --json` has the spend of each run that has ended.
- **By workflow:** no command adds it up. Do it yourself from the newest runs, without the child runs, which their parents already include:

```bash
archon workflow runs --all --limit 500 --json | jq '[.runs[] | select(.parentRunId == null)]
  | group_by(.workflow)[]
  | {workflow: .[0].workflow, runs: length, usd: (map(.spend.usd // 0) | add)}'
```

A run without a cost counts as 0 here, so read the result as a floor. [`archon metrics`](/guides/metrics/) does not answer this: it covers only runs whose nodes return metric records.

**No cap covers a day, a project or the install.** You can [cap one run](/guides/failure-and-resume/#cap-what-a-run-may-use), limit [how many go at once](/reference/capacity/), or stop new work with a [hold](/guides/starts/#hold-new-work).

## How long work waited for a limit

A run that hits a used-up quota or a lasting rate limit [waits and then goes on](/guides/failure-and-resume/#a-usage-limit-pauses-the-run). This lists those waits, also when they are over:

```bash
archon workflow limit-waits --since 7d
```

The first line has the count and the total time. Then each wait has its run and item, when it began and ended or that it still lasts, the provider, and whether it was a used-up quota or a rate limit. `--all` reads every project, and `--json` gives the same as data.

- A wait is listed when any part of it is in the window. Only that part counts as time.
- Runs that waited side by side add up, so the total can be longer than the window.
- Waits from before Archon recorded the provider and the kind of limit say that they are not recorded.
- Starts that a limit held back are not in the list, nor are the waits of deleted runs.

## What each provider reports

- **Claude** reports cost and tokens. After a session is continued, Archon subtracts what was spent before. When it cannot find that number, the cost or the tokens of the node are missing or too low.
- **Codex** reports tokens, never cost. A run with a Codex node has a partial or unknown cost.
- **Pi** reports both.

The cost is what the provider's own software says the tokens are worth. With a subscription, it is not what you pay. In no case is it the bill.

[Provider capabilities](/reference/provider-capabilities/) has the full table.

## Read the tokens

- `input` is everything the model was sent, with what came from the cache. `cacheRead` and `cacheWrite` are parts of it, not extra.
- Cached tokens cost less, so do not work out a price from `input`. Use the recorded cost.
- A missing `cacheRead` means that the provider did not say. `0` means zero.
- `archon workflow get <run-id> --json --verbose` has cost and tokens per node, under `execution.spend`. `--throughput` shows how fast each one wrote.

An agent node that is retried spends again, and what failed tries spent counts in the total.
