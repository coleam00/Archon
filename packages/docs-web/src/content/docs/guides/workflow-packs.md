---
title: Workflow packs
description: Read this when workflows should share prompts, scripts, settings or rules, when you install or change a pack, or when a workflow should be available in every project.
category: guides
area: workflows
audience: [user]
status: current
sidebar:
  order: 24
---

A pack is a folder of workflows that belong together. They share files and settings, and the pack can say which workflow starts after which. A single workflow does not need one.

Archon ships `sdlc-reference`, a small pack to learn from; `archon plugin copy sdlc-reference` puts a copy into your project. To run a software factory, install [archon-software-factory](https://github.com/dynamous-community/archon-software-factory).

## The folder

```text
.archon/workflows/review-kit/
├── .pack/
│   └── pack.yaml          # settings, rules and forge needs. Optional
├── .shared/
│   ├── commands/          # prompts any workflow of the pack can name
│   ├── scripts/           # scripts any workflow of the pack can name
│   ├── schemas/           # output schemas any workflow of the pack can name
│   └── policy/style.md    # documents and code modules
├── review/
│   ├── review.yaml        # exactly one YAML file
│   ├── commands/
│   ├── scripts/
│   └── fixtures/
└── fix/
    └── fix.yaml
```

- Every workflow has its own folder. A workflow file directly in the pack's folder is not a workflow of the pack. `archon validate workflows` warns about it and gives the path it belongs at, when the pack has a `pack.yaml` or an `archon-plugin.json`. Without an `archon-plugin.json` the file still runs, but `pack.yaml` does not apply to it. With one, as in a copy of an installed pack, the file is not loaded at all. Other YAML directly in such a pack's folder, such as `docker-compose.yaml`, gets no message.
- A `command:` or `script:` name is looked up in the workflow's own folder, then in `.shared/`, and **nowhere else**. A pack never uses files from `.archon/commands` or from another pack.
- A node reads a document of the pack through `$PACK_DIR`: `$PACK_DIR/.shared/policy/style.md`.
- Workflows call each other by the `name:` in the YAML, not by the file name.
- To sort many workflows, put them one folder deeper and name those folders in `pack.yaml`: `groups: [stages, steps]`. Folders that hold YAML and are not listed there, such as `tests/`, are left alone.
- `.shared/` can also hold `metric-views.json` and `item-metrics.json`; see [Metrics](/guides/metrics/).

## Where a pack can be

| Place | Available in | Its workflows run as |
|---|---|---|
| `.archon/workflows/<pack>/` in a repository | That project | `name:` |
| `~/.archon/workflows/<pack>/` | Every project on this machine | `name:` |
| Installed with `archon plugin add` | Every project on this machine | `<owner>/<plugin>:<entrypoint>` |
| Bundled with Archon | Every project | `name:` |

Single workflow files can be in the first two places as well. When a project and your home have a workflow file of the same name, the project's wins, and either wins over a bundled one.

## Use a pack someone published

```bash
archon plugin add acme/review-kit
archon workflow list
archon workflow run --workflow acme/review-kit:review --project my-app --input change=42
```

- Only the entrypoints of a pack can be run. Its other workflows are internal.
- A pack in a folder on this machine installs too: `archon plugin add ../review-kit`. Its manifest must name its [`owner`](/guides/publishing-plugins/#the-manifest). `archon plugin update <id>` then installs the folder as it is now. Both leave out the files Git ignores. If an older Archon uses the same home, it still runs your other packs, but it cannot read this one and adds no new plugin until you remove it. Do not update the pack with that Archon: it would look for it on GitHub.
- An installed pack is read-only. `archon plugin update <id>` takes a newer version; a run in progress keeps the one it started with. `archon workflow get <run-id>` prints the pack's commit and tag that a run used, or the digest of a pack installed from a folder.
- To change it, `archon plugin copy <id>` makes a copy in this project's `.archon/workflows/`. The copy runs under plain names, and updates no longer reach it.
- If the pack ships a skill for your agent, `archon skill add --pack <id>` adds it to a project.
- A pack's scripts and prompts run as you. Read them before you install.

Then set its settings and register its rules, as below. There an installed pack is called `<owner>.<name>`, with a dot: `acme.review-kit`, not `acme/review-kit`.

## Settings

A setting is a value the pack leaves to each project. Declare it once, in `.pack/pack.yaml`:

```yaml
# .archon/workflows/review-kit/.pack/pack.yaml
inputs:
  check_command:
    description: The command that proves a change
    default: ""
  strict:
    type: bool
    default: false
  tracker:
    type: enum
    values: [github, linear]
    default: github
  max_usd:
    description: The most one run may spend, in dollars
    required: true
  style_guide:
    description: The project's own style guide
    file: true
    default: docs/style.md
```

Every workflow of the pack reads it like an input: `$INPUTS.check_command`, or `INPUTS_CHECK_COMMAND` in a script. Values are text, and a number is taken as you wrote it, here, in the project's file and in a workflow's own `default:` for a setting: `5` arrives as `5`, and `1.10` as `1.10`, not `1.1`. In `with:`, quote it. (Archon 0.21 and earlier refuse a number without quotes here, and change it in a workflow's default, so quote both in a pack that must work there.) A `list` is comma-separated text, and a `bool` is `true` or `false`. `required: true` refuses a run that has no value. `file: true` refuses a run when the file does not exist, if the workflow reads the setting. `section:` groups settings for display.

The project gives its values in `.archon/packs/<pack>.yaml`:

```yaml
# .archon/packs/review-kit.yaml
settings:
  check_command: bun run test
  strict: true
  max_usd: 5
```

- `<pack>` is the folder's name. **For an installed pack it is `<owner>.<plugin>`**, such as `acme.review-kit.yaml`.
- **A run in a worktree reads the file from the project's base branch**, with your checkout's uncommitted files on top. So a value counts once it has landed there, also for open pull requests, and a pull request cannot change the settings it is checked by. A run in place reads its own folder.
- A file that a `file: true` setting names is opened in the run's own checkout.
- With an unknown name or a wrong type, the run starts and then ends `failed` before any node, with the reason in `archon workflow get <run-id>`. `archon validate workflows` finds both before that.
- A `required` setting without a value refuses the run the same way, and `validate` exits 1 on it, also when you mean to pass the value with `--input`. Without a name, it checks the settings of an installed or bundled pack only when your project has a settings file for that pack. With no such file, name the workflow or add `--all`:

  ```text
  ERROR [pack_settings] /work/my-app/.archon/packs/review-kit.yaml: pack 'review-kit' requires setting 'max_usd'; set it under 'settings:' or pass --input.
  ```

  A workflow that starts another one with `workflow:` gets the same error on that node. A value that every run must be given is not a setting: declare it `required` under the workflow's own `inputs:`.
- The strongest value wins: the run's `--input`, then this file, then a default in the workflow, then the pack's default.
- A run settles its values once, when it starts. A resumed run keeps them.

A block included from the **same** pack reads the settings by itself. A block from **another** pack gets none: pass each one with `with: { strict: $INPUTS.strict }`. A `workflow:` child reads its own pack's settings, and its parent cannot set them.

Every value is held to the setting's type, wherever it comes from:

- A name that is both a workflow's own input and a setting of its pack follows the setting's type, also for a value from `--input`, a rule or `with:`.
- A wrong `default:` in a workflow is refused by `archon validate workflows` and at a start.
- A wrong value in `with:`, on `include:` or `workflow:`, is refused too. Quote a number there: `with: { version: "1.10" }`. Without quotes it is refused, because `1.10` would arrive as `1.1`.
- A value that only the run knows, such as `with: { tracker: $plan.output }`, is checked before the block's steps or the child run start. A wrong one fails there. So does a number from a step's structured output: declare that field `type: string` in the step's `output_format`.

Use a setting for a value that must be exact. An opinion, such as how strict a review is, works better as a document the agent reads.

## Rules: what starts what

A rule says "when X happens, start workflow Y on item Z". A pack declares its rules as `bindings:` in `pack.yaml`. Declaring them **starts nothing**: an operator registers them for one repository.

This is one rule of each kind, for a pack with the workflows `review-change`, `fix-change`, `sweep-changes` and `report-changes`:

```yaml
bindings:
  review-on-label:                 # an event in the repository
    workflow: review-change
    resource: review
    capacity: 2
    overlap: queue
    event:
      kind: label.changed
      actions: [added]
      predicates:
        - { field: label.name, equals: review-me }
        - { field: subject.kind, equals: pr }
    item: { field: subject.number, prefix: pr- }
    inputs:
      change: { event: subject.number }

  fix-after-review:                # a run ended with this outcome
    workflow: fix-change
    resource: fix
    overlap: queue
    limit: { starts: 3 }
    run_ended: { workflow: review-change, outcome: return, checkout: ended-run }
    inputs:
      change: { input: change }
      findings: { result: /findings }

  fix-after-answers:               # an operator answered the questions a run left
    workflow: fix-change
    resource: fix
    overlap: queue
    asks_settled: { workflow: review-change, settled: answered, checkout: asking-run }
    inputs:
      change: { input: change }
      findings: { result: /findings }
      answers: { answers: true }

  review-after-checks:             # what a run was waiting for has happened
    workflow: review-change
    resource: review
    overlap: queue
    event: { kind: checks.settled, actions: [settled] }
    wake: { workflow: review-change, wait: checks, about: checks.revision, checkout: waiting-run }
    inputs:
      change: { input: change }

  weekly-sweep:                    # a timer
    workflow: sweep-changes
    resource: sweep
    overlap: skip
    schedule: { interval_seconds: 604800 }

  morning-report:                  # a time of day
    workflow: report-changes
    resource: report
    overlap: queue
    clock: { at: "08:00", days: weekdays, input: scheduled_for }

  review-by-hand:                  # only when a script or an operator fires it
    workflow: review-change
    resource: review
    overlap: queue
    item: { field: change, prefix: pr- }   # the fire gives the input `change`
```

- `resource` is a named set of slots. Rules with the same name share it, and `capacity` says how many of their runs go at once. `overlap` says whether a start waits (`queue`) or is dropped (`skip`) when all are taken.
- `limit` caps how often the rule starts its workflow on one item. **Give every way back a limit**, or two workflows can send an item back and forth forever. `reset_on: <workflow>` starts the count again.
- `inputs` fills the inputs of the started workflow: literal text, `{ event: ... }`, `{ input: ... }` of the earlier run, `{ result: ... }` from its result, `{ answers: true }`, or `{ item: answers }` for every decision on the item. `{ repo: host }` and `{ repo: path }` name the repository.
- `checkout` continues on the branch the earlier run left. Leave it out for a new worktree.
- `outcome` is a value the earlier workflow ends with. That workflow names the node and the field: `returns: { node: verdict, outcome: outcome }`, where the node's `output_format` declares `outcome` as a required list of allowed values. See [Results](/guides/results/).

**Anyone who can add the label can start paid work.** Pass `--labellers <login,...>` when you register the rules, and only those people can.

[Triggers](/guides/triggers/) explains timers, times of day, rules after a run and how a script [fires a rule by name](/guides/triggers/#fire-a-rule-of-your-own-pack-by-name), [Event sources](/guides/event-sources/) explains events, [Items and stages](/guides/items-and-stages/) explains outcomes and waits, and [Asks](/guides/asks/) explains questions.

### Start at a time of day

**A pack with `clock:` needs Archon 0.22 or later.** An older Archon refuses the whole pack, so none of its workflows load. Say so in `archon-plugin.json`, which is checked at install: `"compatibility": { "archon": ">=0.22.0" }`.

`at` and `days` are required:

```yaml
clock: { at: "08:00", days: weekdays }
clock: { at: ["07:00", "13:30"], days: daily }
clock: { at: "07:00", days: [monday] }
clock: { at: "18:00", days: { month_day: last } }   # or 1 to 28
```

The pack names no time zone: the install adds it, and its operator can [change the time](#set-the-time-of-a-rule). `input` is optional. It names the input that receives the time the start is for, such as `2026-12-29T08:00:00+01:00`.

**Days off are the workflow's to decide.** Let its first node look the day up, and the others depend on the answer. On a holiday the run completes and asks nobody anything:

```yaml
# report-changes.yaml
inputs:
  scheduled_for: { required: true }
nodes:
  - id: day
    bash: |
      if grep -qx "${INPUTS_SCHEDULED_FOR%%T*}" "$PACK_DIR/.shared/holidays.txt"
      then echo '{"off":true}'; else echo '{"off":false}'; fi
    output_format:
      type: object
      properties: { off: { type: boolean } }
      required: [off]
  - id: report
    depends_on: [day]
    when: $day.output.off == 'false'
    prompt: Report what changed since the last working day before $INPUTS.scheduled_for.
```

`holidays.txt` holds one date per line, such as `2026-12-25`.

### Register them

```bash
archon trigger whoami            # prints your user id, as runAsUserId
archon pack bindings review-kit --repo github.com/acme/app --run-as <user-id> --apply --dry-run
archon pack bindings review-kit --repo github.com/acme/app --apply --schedule
```

The second command prints the plan and changes nothing. The third registers the rules, and `--schedule` also installs the timers. It prints the next time of each rule with a `clock`. For an installed pack, write `acme.review-kit`. [Register a pack's rules](/guides/triggers/#register-a-packs-rules) says what must run before they start work, and what a later `--apply` keeps.

- **Validation does not catch every wrong rule, and neither does the dry run.** The dry run skips the checks of rules that follow a run or an answer, so a wrong outcome passes it. `--apply` checks every rule before it writes anything.
- To check every rule and register nothing, leave `--apply` out. The command then only writes the files. Do this after each change to the rules.
- `archon pack graph review-kit` draws which workflow leads to which, and which rules are active here. It also says which provider and model each `@alias` runs on for the rules that start its stage, and what set it: a run config, your own settings, the project, the install or a default tier.

### Set the time of a rule

A pack declares the time and the days of a `clock:` rule, and your install adds the time zone: this machine's, often UTC in a container, or the one you pass to `pack bindings` as `--time-zone`. Each `--apply` prints the next time, the zone and the binding id of every such rule. Change one with:

```bash
archon trigger set <binding-id> --at 07:30
archon trigger set <binding-id> --at 07:00,13:30 --days monday,thursday --time-zone Europe/Stockholm
```

- `--days` takes `daily`, `weekdays`, names of weekdays, or a day of the month: `1` to `28` or `last`.
- **Your choice stays at every later `--apply`**, while the rest of the rule follows the pack. It also stays when you remove the rule and add it again from its copy in the `--out` folder. Both files keep it under `settings`, beside `clock`.
- It works on a rule you wrote too. There, `trigger add` replaces the whole file, so set the time again.
- `--apply` registers a rule that the pack moved from a timer to a time of day, also when you never installed that timer. It removes the old timer, and in the other direction the old rule. If you edited the rule's file by hand, a move in either direction refuses the apply, which prints the steps to take.
- **The time starts nothing by itself.** `archon serve` or the wake job must run: see [who starts the work](/guides/starts/#who-starts-the-work).

## What the pack needs from the forge

A pack whose workflows call GitHub lists the operations they use:

```yaml
forge:
  operations: [pr.view, pr.create, checks.state]
```

Archon then checks each new run before it starts: is there a plugin for the repository's host, does it offer these operations, and does the credential work. A problem refuses the run before it costs anything. **The check only reads**, so it does not prove that the credential may write.

By default it asks about the project's git remotes. When the workflows take the repository as inputs, name them with `repository: { host: repo_host, path: repo_path }`, and a run is checked against that one. See [Forge](/reference/forge/).

## Check a pack

```bash
archon validate workflows
archon workflow test review-change
archon workflow types review-kit
```

`validate` checks files, references and settings. It reads the settings file of the project you run it in, so while you write a pack, give its `required` settings a value there. `test` replays the fixtures without a model; see [Test a workflow](/guides/testing-workflows/). `types` writes TypeScript types for what the nodes return, so that a script which reads a missing field does not compile. Add `--check` to it in CI.

To try a pack against a project before you install or commit it, name its folder: `archon workflow try --workflow review-change --project my-app --source ../review-kit`. The folder needs an `archon-plugin.json` for this.

To share the pack, see [Publish a workflow pack](/guides/publishing-plugins/).
