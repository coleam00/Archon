---
title: Metrics
description: Track counts and judged scores across workflow runs with archon metrics.
category: guides
area: workflows
audience: [user]
status: current
sidebar:
  order: 13
---

A metric is an ordinary node output. Any node that returns a top-level `metrics` array
of records stores them with its completion, and `archon metrics` and `GET /api/metrics`
aggregate those records across runs by name, time window and subject. There is no
metric node type and no metric config file: a script node counts, a prompt node judges.
A pack can declare [overview cards](#overview-cards-a-pack-declares) for the console, but
they only display records; they never define a metric. Figures about a project's items,
such as a merge rate, are not records at all: a pack [declares them as
data](#item-metrics-a-pack-declares) and the engine computes them from its own record of
the items and their runs.

## A count metric from a script node

This workflow records one `repo.commits` record per commit of the last 30 days. Each
record names the commit as its `subject` and its commit time as `at`, so running the
workflow again replaces the same records instead of counting them twice.

```yaml
name: count-commits
description: Record each recent commit as a repo.commits metric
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

## A judge metric from a prompt node

A prompt node can return records itself. An SDK-enforced provider fails a node whose
output misses its schema without asking again, so give the node the complete record
schema below as its `output_format`. JSON is valid YAML, so the block can be pasted
under `output_format:` as it is.

```yaml
nodes:
  - id: judge
    prompt: |
      Read README.md and judge how clearly it tells a new user how to install and run
      the project, from 0 (not at all) to 1 (completely). Return one metric record:
      name docs.readme_clarity, kind score, unit ratio, subject README.md,
      instrument readme-judge-v1 and instrument_node judge.
    allowed_tools: [Read]
    output_format: # paste the record schema from the next section here
```

Codex structured output requires every declared property to be required, so it refuses
this schema's optional fields. On Codex, have the prompt node return its own verdict
shape and map the verdict to records in a script node that follows it. The example also
names `allowed_tools`, which Codex cannot apply, so a Codex run refuses the node before
any node starts; drop the field from a node that must run on Codex.

## The record schema

Every `metrics` key is checked against the engine's record schema when the node
completes, whatever the node's own `output_format` says. A malformed record fails the
node as an output-contract failure. A node output without a `metrics` key is not
affected; to use the key for something else, rename it.

```json
{
  "$schema": "https://json-schema.org/draft/2020-12/schema",
  "type": "object",
  "properties": {
    "metrics": {
      "type": "array",
      "items": {
        "oneOf": [
          {
            "type": "object",
            "properties": {
              "name": {
                "type": "string",
                "maxLength": 128,
                "pattern": "^[a-z0-9_]+(\\.[a-z0-9_]+)*$"
              },
              "unit": {
                "type": "string",
                "pattern": "^[a-z0-9_%/.-]{1,32}$"
              },
              "subject": {
                "anyOf": [
                  {
                    "type": "string",
                    "maxLength": 256
                  },
                  {
                    "type": "null"
                  }
                ]
              },
              "at": {
                "type": "string",
                "format": "date-time"
              },
              "runs": {
                "minItems": 1,
                "maxItems": 20,
                "type": "array",
                "items": {
                  "type": "string",
                  "pattern": "^(?:[0-9a-f]{32}|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$"
                }
              },
              "instrument": {
                "type": "string",
                "pattern": "^[A-Za-z0-9_.:@/-]{1,128}$"
              },
              "instrument_node": {
                "type": "string",
                "minLength": 1,
                "maxLength": 255
              },
              "kind": {
                "type": "string",
                "const": "count"
              },
              "value": {
                "type": "number",
                "minimum": 0
              }
            },
            "required": [
              "name",
              "unit",
              "subject",
              "kind",
              "value"
            ],
            "additionalProperties": false
          },
          {
            "type": "object",
            "properties": {
              "name": {
                "type": "string",
                "maxLength": 128,
                "pattern": "^[a-z0-9_]+(\\.[a-z0-9_]+)*$"
              },
              "unit": {
                "type": "string",
                "pattern": "^[a-z0-9_%/.-]{1,32}$"
              },
              "subject": {
                "anyOf": [
                  {
                    "type": "string",
                    "maxLength": 256
                  },
                  {
                    "type": "null"
                  }
                ]
              },
              "at": {
                "type": "string",
                "format": "date-time"
              },
              "runs": {
                "minItems": 1,
                "maxItems": 20,
                "type": "array",
                "items": {
                  "type": "string",
                  "pattern": "^(?:[0-9a-f]{32}|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$"
                }
              },
              "instrument": {
                "type": "string",
                "pattern": "^[A-Za-z0-9_.:@/-]{1,128}$"
              },
              "instrument_node": {
                "type": "string",
                "minLength": 1,
                "maxLength": 255
              },
              "kind": {
                "type": "string",
                "const": "score"
              },
              "value": {
                "type": "number"
              },
              "calibrates": {
                "type": "string",
                "maxLength": 128,
                "pattern": "^[a-z0-9_]+(\\.[a-z0-9_]+)*$"
              }
            },
            "required": [
              "name",
              "unit",
              "subject",
              "kind",
              "value"
            ],
            "additionalProperties": false
          }
        ]
      }
    },
    "metric_dimensions": {
      "type": "array",
      "items": {
        "type": "object",
        "propertyNames": {
          "type": "string",
          "pattern": "^[a-z][a-z0-9_]{0,31}$"
        },
        "additionalProperties": {
          "type": "string",
          "pattern": "^[A-Za-z0-9_.:@/-]{1,64}$"
        },
        "maxProperties": 8
      }
    }
  },
  "required": [
    "metrics"
  ],
  "additionalProperties": false
}
```

- `name`: dot-separated lowercase segments, such as `factory.prs_merged`.
- `kind`: `count` sums its values; `score` takes their mean. A score whose values are all
  0 or 1 is a rate.
- `unit`: what the value counts or measures, such as `prs` or `ratio`.
- `subject`: what the record is about, such as a pull request URL, or `null`.
- `at`: when the outcome happened. Without it, the node's completion time is used.
- `instrument`: what measured the value, such as a hash of a judge's prompt.
- `calibrates`: on a `score`, the metric this score calibrates.
- `runs`: the runs that produced the outcome, 1 to 20 run ids. A record without `runs` was
  produced by the run that returned it. Name the runs that did the work, not the metric
  run that observed it: a merged pull request belongs to the runs that built it. Don't
  list both a run and its child run, since a parent's cost already includes its children.
- `instrument_node`: the node that did the measuring, such as a judge's prompt node. The
  engine reads which models ran it, in the run that returned the record and in that run's
  child runs, and keeps the result as the record's `measured_by`. You never declare a model.

Records hold only these fields. A record with any other key is refused, so a record
cannot carry credentials, prompt contents or messages beyond its bounded `subject` and
`instrument`.

A node may also return `metric_dimensions` beside `metrics`: one entry per record, at the
same position, naming values a query can split the metric by, such as
`[{ "route": "plan" }, {}]`. `{}` is a record without dimensions. An entry holds up to 8
values; a key is a letter followed by up to 31 characters of `[a-z0-9_]`, and a value is 1
to 64 characters of `[A-Za-z0-9_.:@/-]`. An output whose `metric_dimensions` does not hold
one entry per record fails like a malformed record. Dimensions are not part of the name's
definition or of the record's identity: a re-measured subject whose dimension changed
replaces its old record. See [Splitting by a dimension](#splitting-by-a-dimension).

Dimensions sit beside the records rather than inside them so that a binary that predates
them still reads every record and counts it, without its dimensions. A binary reading
stored records also ignores a record key it does not know, so a record a newer binary
extends still counts.

## How records are counted

- **A name has one meaning.** The first stored record of a name fixes its `kind`, `unit`
  and `calibrates`. A later record that disagrees is left out of every aggregate and
  reported as refused, with both definitions. To fix a wrong first definition, rename the
  metric, or delete the run that wrote it.
- **The latest record per subject wins.** For a non-null `subject`, the latest stored
  record of a name, subject, instrument and `measured_by` replaces the earlier ones, so
  re-measuring a subject never counts it twice, and judging it again on another model keeps
  the first model's judgment. A `subject: null` record counts once for each run of
  the node that returned it, and once for each loop iteration it ran in.
- **Only a node's final result counts.** When a node runs again in the same run and loop
  iteration, or its completion is later marked failed, only its last result counts, and a
  failed one counts nothing. Each loop iteration of a node is its own result. A `workflow:`
  node, a `loop_group` or a fan-out include that passes on another node's output does not
  count its records again.
- **Windows use `at`.** A record falls in a window by `at`, or by its completion time when
  it has none. The window includes its start and excludes its end.
- **Instruments are kept apart.** A name reports one entry per `instrument` and
  `measured_by`, so a new judge version, or the same judge on another model, never averages
  with the old one. The headline (`headline_instrument` and `headline_measured_by`) is the
  identity of the newest record.
- **Only the measuring node's model counts.** `measured_by` is the sorted model labels that
  ran `instrument_node`. Adding another prompt node to the metric workflow, or a child run
  that fails before its judge node, leaves it unchanged. A record without `instrument_node`
  has an empty `measured_by`.
- **Records live with their runs.** Deleting a run, for example with
  `archon workflow cleanup --yes`, deletes its records.

## Intervals and spend

Every entry reports `n`, the records it counts after the rules above. A `score` with at
least two records also reports a 95% `interval`: the Wilson score interval when every value
is 0 or 1, so the score is a rate, and otherwise the mean ± t(0.975, n−1) · s / √n. A
`count` has no interval.

Each entry also reports the `cost` of its producing runs: `usd`, `input_tokens` and
`output_tokens` summed over the distinct runs its records name, each run once. Providers
that report no cost, such as Codex, add tokens but no cost, so the sum is a floor, never a
total. `runs_without_cost`, `runs_without_tokens` and `runs_missing` count the runs that
added nothing to it: runs that recorded no cost, no tokens, or no longer exist.
`runs_partial_cost` counts runs that recorded a cost although an AI step in them, or in a
run below them, recorded none, such as a Codex step in a run of Claude steps: their cost
covers only some of their steps. `usd` is `null`, not `0`, when no run recorded a cost. Tokens of differently priced models do not compare as
spend.

## Comparing before and after a change

`archon metrics <name> --compare <cut>` (or `compare=` on the API) splits each entry's
records by when their producing runs started. A record whose runs all started before the
cut is in `before`; one whose runs all started at or after it is in `after`. The record's
`at` does not decide it: a pull request merged after a change, but built by runs that
started before it, belongs to `before`.

```bash
archon metrics sdlc.pr_merge_rate --since 60d --compare 2026-10-15T09:30:00Z
```

- **Straddling.** A record with runs on both sides of the cut, such as a pull request
  built before the change and fixed after it, is in neither cohort. `straddling` counts it.
- **Unattributed.** A record with a named run that no longer exists is in neither cohort,
  because that run's start is unknown. `unattributed` counts it. It is never credited to its
  surviving runs or to the run that returned it. It still counts in the entry's `value`.
- **The difference.** `delta` is `after − before`, with its own 95% `delta_interval`:
  Newcombe's hybrid score interval for a rate, Welch's interval for other scores. Each
  cohort needs at least two records. `separated` is true when that interval excludes zero.
  Don't judge by whether the two cohort intervals overlap: that is far stricter than a
  test of the difference, and two rates can differ while their intervals overlap.
- **Pick the cut by when the install ran the change.** The cut is when the install's
  checkout picked the change up, not when the change merged.
- **The after cohort is younger.** It has had less time for slow outcomes, such as a pull
  request being merged, to resolve. Read a comparison after the after cohort has settled.

A comparison is observational. The cohorts differ in the change and in everything else
that changed around the cut, and in the work each cohort happened to run: an install
that sends different kinds of work to different models, for example, changes both at once. The text output of
`archon metrics --compare` ends with a line that says so. Showing that a change caused a difference needs runs
assigned to each side independently of the work.

## Comparing models

`archon metrics <name> --by-model <node>` (or `byModel=` on the API) splits each entry's
records by the model that ran `<node>` in their producing runs and the runs below them,
such as the child runs of a `workflow:` node or a fan-out.

```bash
archon metrics sdlc.pr_merge_rate --since 60d --by-model ship__deliver__rounds.review__code
```

- **Model labels.** A label is the provider, the model and the effort when recorded, such
  as `claude/claude-opus-5-5@high`. The model is the one the provider reported running when
  it reports one, otherwise the requested model, so an alias and the model it resolves to
  share a label: `claude/opus` and `claude/claude-opus-5-5` are one group. Providers that
  report no model, such as Codex, keep the requested one. Each group lists the
  `requested_models` and `resolved_models` it merged.
- **Mixed and none.** A record whose runs ran the node on more than one label is in
  `mixed`; one whose runs never ran it is in `none`. A record with a named run that no
  longer exists is in no group, and `unattributed` counts it.
- **The difference.** Each group reports its `value`, `n`, `interval` and `cost`, and
  `delta_vs_rest` against the other model groups combined, with its own interval and
  `separated`, computed the same way as `--compare`.
- **Node ids are per workflow.** A node id names a node inside one workflow, with any
  `include:` prefix. The same step can be `ship__deliver__rounds.review__code` inside one
  workflow and `review__code` in another. A query has no workflow filter, so with
  `--by-model ship__deliver__rounds.review__code` the other workflow's records fall in
  `none`, and `none` reports its difference from the model groups combined. Read a
  `none` group as other work, not as a model.
- **A node no run ran fails.** When at least one of the window's producing runs still
  exists and none of them ran `<node>`, the query fails and lists the AI node ids they did
  run, at most 50: `archon metrics` exits `2`, and the API returns 400. Without an
  existing producing run there is nothing to check the node against, and the query
  succeeds: a window with no records reports none, and records whose runs were all
  deleted are counted as `unattributed`.
- `--by-model` cannot be combined with `--compare` or `--by-dimension` in one query.

A model split is observational, like a cohort comparison. Each model ran the work it was
routed: an install that sends different kinds of work to different models mixes the model
with the task in any difference it shows. The text output ends with a line that says so.
Showing a model effect needs work assigned to each model independently of its size.

## Splitting by a dimension

`archon metrics <name> --by-dimension <key>` (or `byDimension=` on the API) splits each
entry's records by the value their `metric_dimensions` entry holds for `<key>`. A pack that
needs a metric per route, size or issue type writes each record once with that value,
rather than once per name.

```bash
archon metrics sdlc.issues_merged --since 30d --by-dimension route
archon metrics sdlc.issue_asks --since 60d --by-dimension route --compare 2026-10-15T09:30:00Z
```

- **Groups.** One group per value, ordered by value, then `none` for records that do not
  carry the key. Each group reports its `value`, `n`, `interval` and `cost`, and
  `delta_vs_rest` against the other values combined (never against `none`), with its own
  interval and `separated`, computed the same way as `--by-model`.
- **With `--compare`.** Each group also carries its own `compare` block, with the same
  cohorts, `straddling` and `unattributed` counts as a whole-entry comparison. The entry
  then has no `compare` block of its own.
- **A key no record carries fails.** When the window holds records and none carries
  `<key>`, the query fails and lists the dimension keys they do carry, at most 50:
  `archon metrics` exits `2`, and the API returns 400.
- `--by-dimension` and `--by-model` cannot be combined in one query.

A dimension split is observational too: each value covers different work, so a difference
mixes the dimension with the work. The text output ends with a line that says so.

Metric names are shared by every project on the install. Pass `--project` to read one
codebase's records; their names keep the install's definitions.

## Reading metrics

```bash
archon metrics                                   # every metric of the last 30 days
archon metrics docs.readme_clarity --since 2w    # one metric
archon metrics repo.commits --since 2026-10-01 --until 2026-10-08 --json
archon metrics --project acme/widgets
curl 'http://localhost:3090/api/metrics?name=repo.commits&since=7d'
```

Each metric reports its `value` (the sum or the mean), `median` for scores, `n` (the records counted), its
`interval`, the `cost` of its producing runs, its latest record and a daily `series`, per
instrument and `measured_by`, a `compare` block when a cut is given without a dimension
key, a `by_model` block when a node is, and a `by_dimension` block when a dimension key
is, with a `compare` block in each of its groups instead when a cut is also given. `archon metrics` exits `4` when it
refused a record, and prints each refusal to stderr. See
[`archon metrics`](/reference/cli/#metrics-name) and
[`GET /api/metrics`](/reference/api/#metrics) for every option.

The console shows the same report under **Metrics**: `/console/metrics` for every project,
and a project's Metrics tab for its own records, over the last 7, 30 or 90 days
(`?window=7d`, the default, `30d` or `90d`). It has two screens:

- **The overview** shows the cards workflow packs declare (see below), and an alert when a
  record was refused or a pack's declaration could not be read.
- **Details** (`/console/metrics/details`, or `.../metrics/details` under a project) has one
  row per metric that calibrates nothing: its plain name and id, its value over the window
  with a daily sparkline, the number of records it is based on, the known cost of its
  producing runs and its latest record. A metric's newest instrument is shown; the row names
  any older ones as hidden. Under the table, a box per calibrated metric names its headline
  instrument and models and each calibrating score measured by exactly that identity, read
  from the last 365 days of records, or says it is not calibrated for this version.
  Refused records are listed above the table.

## Overview cards a pack declares

A workflow pack chooses its overview cards in `<pack>/.shared/metric-views.json`. The file
is display only: it changes no workflow, script or run, and the console renders whatever is
declared without knowing any pack's metric names.

```json
{
  "names": {
    "factory.prs_merged": "PRs merged",
    "factory.tests_unprotective": "Useless tests"
  },
  "cards": [
    {
      "shape": "count",
      "title": "PRs merged",
      "metric": "factory.prs_merged",
      "breakdown": [{ "metric": "factory.prs_opened", "label": "opened" }]
    },
    {
      "shape": "ratio",
      "title": "Useless tests",
      "numerator": "factory.tests_unprotective",
      "denominator": "factory.tests_added",
      "denominator_label": "new tests",
      "calibration": {
        "metric": "factory.tests_unprotective_judge_catch_rate",
        "label": "judge catches",
        "rough_below": 0.8
      }
    },
    {
      "shape": "score",
      "title": "Time to land",
      "metric": "factory.time_to_land",
      "statistic": "median",
      "unit": "minutes"
    },
    {
      "shape": "cost_per",
      "title": "Cost per PR",
      "metric": "factory.prs_merged",
      "cost_of": "factory.prs_opened"
    }
  ]
}
```

Score cards need an Archon release after 0.17.2. Archon 0.17.2 and earlier reject the whole
`metric-views.json` when it holds a score card, so the pack's count cards and display names
disappear from those operators' dashboards too. A published pack that declares a score card
should set `"compatibility": { "archon": ">0.17.2" }` in its manifest; see
[publishing plugins](/guides/publishing-plugins/).

`names` gives the Details screen plain names for metric ids. `cards` holds one to six cards,
each with one of the following shapes:

| Shape | Shows |
|-------|-------|
| `count` | The metric's value, and up to four `breakdown` counts as "12 opened". |
| `ratio` | `numerator` as a share of `denominator`, with a bar and "3 of 12 new tests". With a `calibration`, adds "judge catches 9 of 10", and a "rough" pill while the calibration's mean is below `rough_below`. |
| `score` | The `median` or `mean` selected by `statistic`, using the newest instrument for the metric. Set `unit` to the unit on the records. For example, `"unit": "minutes"` displays 120 as “2 h”. An empty window shows “no records in this window”. |
| `cost_per` | The known cost of the metric's producing runs per counted item. With `cost_of`, the cost is that metric's producing runs instead, so cost per merged PR can carry the cost of PRs that never merged. |

Every figure on a card comes from one instrument identity: the card's metric's newest
instrument and its `measured_by`. A breakdown count or a denominator recorded only by another
instrument shows "not recorded", never 0, and so does a `cost_of` metric. On `count`, `ratio` and `cost_per` cards, the
counted fields (`metric`, `breakdown`, `numerator`, `denominator`, `cost_of`) each require
a count instrument. A score in one of those fields shows "not recorded". A calibration is a score metric that `calibrates`
the numerator with one record per labelled case, 1 when caught and 0 when missed; it counts
only at exactly the numerator's identity and with a mean between 0 and 1, otherwise the card
says "not calibrated". The calibration is read from the last 365 days of records, which load
separately: until they do, the pill says "calibration loading", and if they fail it says
"calibration unavailable" while the other cards still show. Cost per item is a floor, shown
as `≥ $…`, and stays a dash until more than half of the producing runs record a cost.

Declarations are read from every place a pack lives: bundled packs (unless
`defaults.loadDefaultWorkflows` is `false`), `~/.archon/workflows/<pack>/`,
`<project>/.archon/workflows/<pack>/` and installed packs. A same-named pack folder's
declaration at a higher scope replaces a lower one's (bundled < global < project). A file
that is not JSON or does not match the shapes, or a scope that cannot be read, is reported by
[`GET /api/metric-views`](/reference/api/#metrics) and on the overview, and the other packs'
cards still show.

## Item metrics a pack declares

A figure about a project's items, such as lead time, review rounds, answers per item or
the share of items that merged, comes from the engine's own record: the [items with a run
in the window](/reference/cli/#workflow-items), each with all its runs, its answers and its
[recorded merge](/reference/cli/#item-merge-record). A pack declares what each figure means in
`<pack>/.shared/item-metrics.json`, and `archon metrics --project <project>` evaluates it over
the same window as the records. No script computes it and the pack keeps no second record.

```json
{
  "metrics": [
    { "name": "sdlc.merge_rate", "op": "share", "where": { "merged": true } },
    {
      "name": "sdlc.review_rounds_per_merged_item",
      "op": "count",
      "of": "runs",
      "runs": { "workflow": ["archon-review"] },
      "items": { "merged": true }
    },
    {
      "name": "sdlc.lead_time",
      "op": "duration",
      "from": { "run": "first", "at": "started" },
      "to": "merged",
      "group_by": "first_run.workflow"
    }
  ]
}
```

Each definition has a `name` (a metric name), an `op`, and optionally `items`, a condition
that narrows the population, and `group_by`. The population is the items with one of their
own runs started in the window that match `items`. The semantics are fixed:

| `op` | Figure |
|------|--------|
| `share` | The population items that match `where`, as a share of the population: `value`, `numerator`, `denominator`. |
| `count` with `of: "runs"` | Per item, its runs that match `runs`: `value` is the mean per item, with `total` and `n` items. |
| `count` with `of: "answers"` | Per item, its answers of the listed `kinds` (`attention`, `gate`, `ruling`, `ask`, `asks_settled`; all when absent), as above. |
| `duration` | Per item, the hours from `from` to `to`: `value` is the mean over the `n` items that have both times, and `missing` counts the rest. |

`value` is null when the population gives none. A run filter (`runs`, `has_run`, `last_run`,
`of`) lists the `workflow`, `status` and `outcome` values a run must have; every field given
must contain the run's value, and a run with no outcome matches no `outcome` list. An item
condition holds when each given field does: `merged` (whether a merge is recorded), `has_run`
(one of its runs matches) and `last_run` (its latest started run matches). A time is
`"merged"`, or `{ "run": "first" | "last", "at": "started" | "completed", "of": <run filter> }`.
`group_by` is `first_run.workflow`, `last_run.workflow` or `last_run.outcome`, and adds the
same figures per group, with items that have no such value in a `null` group listed last.

What a figure means stays the pack's: which workflow is a review round, and whether merged
is the recorded fact or a run outcome. The engine applies the definition and decides nothing
about it. There is no expression language: a key the schema does not know refuses the whole
file. Declarations are found as metric views are, and a file that does not read is reported
under `item_metrics.errors` and on stderr while the other packs still report. Every page of
the window is read, so the figures cover every item, not one page.
