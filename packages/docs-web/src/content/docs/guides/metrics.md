---
title: Metrics
description: Read this when you want to count or judge what runs produced.
category: guides
area: workflows
audience: [user]
status: current
sidebar:
  order: 8
---

A metric is a number that a workflow node returns. Any node whose output has a `metrics` list records it, and `archon metrics` adds the records up across runs. A script node counts, such as pull requests merged. A prompt node judges, such as how clear a README is.

## Count something

This workflow records one commit as one record:

```yaml
name: count-commits
description: Record each recent commit as a repo.commits metric.
mutates_checkout: false
nodes:
  - id: count
    runtime: bun
    script: |
      const log = Bun.spawnSync(['git', 'log', '--since=30 days ago', '--format=%H %cI']);
      if (log.exitCode !== 0) throw new Error(log.stderr.toString());
      const metrics = log.stdout.toString().trim().split('\n').filter(Boolean).map(line => {
        const [sha, at] = line.split(' ');
        return { name: 'repo.commits', kind: 'count', unit: 'commits', value: 1, subject: sha, at };
      });
      console.log(JSON.stringify({ metrics }));
    output_format:
      type: object
      required: [metrics]
      properties:
        metrics: { type: array }
```

```bash
archon workflow run --workflow count-commits --project my-app
archon metrics repo.commits --since 7d
```

Each record names its commit as `subject`, so you can run the workflow again every day and no commit counts twice.

## Judge something

Let a prompt node return the record itself. Describe the record in its `output_format`, and fix the values that must not vary:

```yaml
name: judge-readme
description: Judge how clearly the README tells a new user how to start.
mutates_checkout: false
nodes:
  - id: judge
    prompt: |
      Read README.md. Judge how clearly it tells a new user how to install and run the
      project, from 0 (not at all) to 1 (completely). Return one metric record.
    output_format:
      type: object
      additionalProperties: false
      required: [metrics]
      properties:
        metrics:
          type: array
          items:
            type: object
            additionalProperties: false
            required: [name, kind, unit, value, subject, instrument, instrument_node]
            properties:
              name: { type: string, enum: [docs.readme_clarity] }
              kind: { type: string, enum: [score] }
              unit: { type: string, enum: [ratio] }
              value: { type: number }
              subject: { type: string, enum: [README.md] }
              instrument: { type: string, enum: [readme-judge-v1] }
              instrument_node: { type: string, enum: [judge] }
```

Change `instrument` whenever you change the prompt. Scores from different instruments are never averaged.

Codex accepts only schemas in which every property is required, as here. If a record needs optional fields there, let the prompt node return its own shape and turn it into records in a script node after it.

## The record

| Field | Meaning |
|---|---|
| `name` | Lowercase words with dots, such as `factory.prs_merged`. Required |
| `kind` | `count` is summed. `score` is averaged. Required |
| `value` | The number. A count is 0 or more. Required |
| `unit` | What is counted, such as `prs` or `ratio`. Required |
| `subject` | What the record is about, such as a pull request URL, or `null`. Required |
| `at` | When it happened, as an ISO time. Default: when the node completed |
| `runs` | 1 to 20 run ids that did the work, whose cost is counted. Default: this run |
| `instrument` | What measured it, such as `readme-judge-v1` |
| `instrument_node` | The node that judged. Archon looks up which model ran it |
| `calibrates` | On a score: the metric whose judge this score checks |

A record with a missing, wrong or unknown field fails the node. An agent is [asked to correct it](/guides/results/#what-happens-when-the-output-does-not-fit) first. If a node needs a `metrics` key for something else, rename the key.

Beside `metrics`, a node can return `metric_dimensions`: one object per record, in the same order, such as `[{ "route": "plan" }, {}]`. You can split a metric by these values.

## How records add up

- **The first record of a name fixes its kind and unit.** A later record that differs is left out and reported. Use a new name.
- **The latest record of a subject wins.** Measuring again replaces the old value. A record with `subject: null` counts once per run.
- **`at` decides the time window**, not the time of the run.
- **`runs` decides the cost.** Name the runs that did the work, not the run that measured it. Do not list a run together with its sub-runs.
- **Another judge is another number.** Records are kept apart by `instrument` and by the models that ran `instrument_node`.
- **Records live with their runs.** `archon workflow cleanup` that deletes a run deletes its records.

## Read the numbers

```bash
archon metrics                                  # every metric, last 30 days
archon metrics docs.readme_clarity --since 2w
archon metrics --project my-app --json          # one project
```

All projects of the install share the metric names, so pass `--project` to read one. The console shows the same figures under **Metrics**.

Each metric has its `value`, the number of records `n`, the cost of the runs behind it, and for scores the median and a 95% interval. The cost is a floor, never a total: Codex reports tokens and no cost, and `runs_without_cost` says how many runs added none.

### Compare

| Question | Pass |
|---|---|
| Did it get better after a change? | `--compare <ISO time>` |
| Does it differ by the model that ran a node? | `--by-model <node>` |
| Does it differ by a dimension? | `--by-dimension <key>` |

`--by-dimension` combines with `--compare`. `--by-model` combines with neither.

- For `--compare`, use the time your install picked up the change, not the time it was merged. `archonBuilds` and `installedPack` in `archon workflow get <run-id> --json` name the Archon and the pack commit of a run, so the first run that names the change gives the time. Records are split by when their runs started. A record with runs on both sides counts in neither.
- Look at `separated`. It is true when the interval of the difference does not contain zero. Two intervals that overlap prove nothing by themselves.
- The newer group has had less time. Slow outcomes, such as merges, are still missing from it.
- A node id belongs to one workflow, and includes the prefix of its include, such as `review__code`. `none` holds the records of runs that never ran that node.
- A node or key that no record has is refused, with a list of the ones that exist.

These comparisons show a difference, not its cause. If small tasks go to one model and large ones to another, the difference between the models is also the difference between the tasks.

## Figures about items

Merge rate, lead time and review rounds need no records. Archon knows the runs, answers and merges of each [item](/guides/items-and-stages/). A pack declares the figures in `<pack>/.shared/item-metrics.json`:

```json
{
  "metrics": [
    { "name": "factory.merge_rate", "op": "share", "where": { "merged": true } },
    {
      "name": "factory.review_rounds",
      "op": "count",
      "of": "runs",
      "runs": { "workflow": ["sdlc-review"] },
      "items": { "merged": true }
    },
    {
      "name": "factory.lead_time",
      "op": "duration",
      "from": { "run": "first", "at": "started" },
      "to": "merged"
    }
  ]
}
```

`share` is the part of the items that match `where`. `count` is the mean per item of its `runs` or `answers`. `duration` is the mean in hours. All look at the items with a run that started in the window. `archon metrics --project <project>` prints them.

A `workflow` value is the `name:` of a workflow in the same pack, never the public `owner/plugin:<entrypoint>` name. The pack therefore reads its own runs the same way in the project and installed. Runs of other packs do not match, whatever their workflow is called. Neither do runs recorded before Archon stored the pack's workflow name. A filter without `workflow` looks at every run on the item.

`group_by` also gives the figure for each group of items: by `first_run.workflow`, `last_run.workflow` or `last_run.outcome`. The two workflow groups carry the same `name:`. An item whose first or last run is another pack's, or recorded no pack, is in the group `(none)`, which is `null` in JSON.

A pack that moves from the project to an install counts as another pack, so its installed copy does not count the earlier runs.

## Cards in the console

A pack chooses the cards on the console's metrics page in `<pack>/.shared/metric-views.json`:

```json
{
  "names": { "factory.prs_merged": "Pull requests merged" },
  "cards": [
    { "shape": "count", "title": "Merged", "metric": "factory.prs_merged" },
    {
      "shape": "ratio",
      "title": "Useless tests",
      "numerator": "factory.tests_useless",
      "denominator": "factory.tests_added",
      "denominator_label": "new tests"
    },
    { "shape": "cost_per", "title": "Cost per merge", "metric": "factory.prs_merged" }
  ]
}
```

It takes one to six cards, of the shapes `count`, `ratio`, `score` and `cost_per`. A `score` card also needs `statistic` (`mean` or `median`) and `unit`. The file changes only what is shown. A file that does not read is reported on the page, and the other packs' cards still show.
