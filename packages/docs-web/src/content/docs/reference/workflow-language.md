---
title: Workflow language
description: Read this when you need a workflow field, a node kind, or where a workflow file goes.
category: reference
area: workflows
audience: [user, operator]
sidebar:
  order: 1
---

A workflow is a YAML file that declares a graph of nodes. Each node runs an agent, a script, a loop, a pause or another workflow. This page is the map: every field in one line, and the page that explains it.

To build a workflow step by step, start with [your first workflow](/getting-started/first-workflow/).

```yaml
name: fix-issue
description: Investigate an issue, then fix it in a fresh session

nodes:
  - id: investigate
    prompt: |
      Find the cause of this issue and write it to $ARTIFACTS_DIR/cause.md.
      $ARGUMENTS

  - id: fix
    depends_on: [investigate]
    context: fresh
    prompt: Read $ARTIFACTS_DIR/cause.md, fix the cause and commit the fix.
```

Nodes that do not depend on each other run in parallel, [layer by layer](/guides/order-and-conditions/). After each edit, run `archon validate workflows <name>`: many mistakes only warn, and it is where you see the warning.

## Where files go

```text
.archon/workflows/
├── my-pack/                    a pack
│   ├── .shared/                files its workflows share
│   │   ├── commands/
│   │   ├── scripts/
│   │   └── schemas/
│   └── release/                one workflow
│       ├── release.yaml        exactly one YAML file
│       ├── commands/           prompts that `command:` names
│       ├── scripts/            files that `script:` names
│       └── fixtures/           tests
└── triage.yaml                 a workflow without a pack
```

- **In a pack**, a workflow finds a command or script in its own folder, then in the pack's `.shared/`. It never takes one from another pack. [Workflow packs](/guides/workflow-packs/) has the rest: settings, rules and group folders.
- **Without a pack**, a workflow is `<name>.yaml` or `<group>/<name>.yaml` directly under `workflows/`. It uses `.archon/commands/` and `.archon/scripts/`.
- **For every project**, put the same tree under `~/.archon/workflows/`.
- Every YAML file under one `workflows/` folder needs its own file name, also in different packs.
- When two workflows have the same `name:`, the project's wins over `~/.archon`, which wins over a bundled one.
- An installed pack's workflow is named `owner/plugin:entrypoint`, so it never collides.

### Which version of a file runs

| Command | Reads |
|---|---|
| `archon workflow run` | The project's base branch, fetched now, with the uncommitted files of the registered checkout on top. Commits that exist only on your local branch do not count. |
| `archon workflow dry-run` | The same, for the directory you run it in |
| `archon validate workflows`, `archon workflow test` | The directory you run it in, as it is |
| `archon workflow try --source <dir>` | That directory, as it is |

A run that works in place, such as one in a folder project or with `worktree.enabled: false`, reads the checkout as it is. Every run copies its workflow files when it starts, so later edits do not change it, also not when you resume it.

## Workflow fields

| Field | What it does |
|---|---|
| `name` | Required. The name you run it by: `review`, or `triage/review` |
| `description` | Required. Say what it does, when to use it and when not to: an assistant picks a workflow by this text |
| `nodes` | Required. The graph |
| `inputs` | The values the workflow accepts; see [below](#inputs-and-returns) |
| `returns` | The node whose output is the result, and what Archon reads from it; see [below](#inputs-and-returns) |
| `provider`, `model`, `effort` | Defaults for the agent nodes; see [models](#providers-and-models) |
| `fallbackModel`, `betas`, `sandbox` | Defaults for the node options of the same name. Claude only |
| `webSearchMode` | Codex's search tool: `disabled`, `cached` or `live`. Unset here and in your config, Codex decides, and that can be live search. A workflow that must not search sets `disabled`. That does not limit other network access. There is no node field for it |
| `persist_sessions` | Default for each agent node's `persist_session`; see [sessions](/guides/sessions/) |
| `budget` | A cap for the whole run: `max_work_units`, `max_spend_usd`. Not in a workflow with a loop, a `workflow:` node or a `fan_out`; see [when a node fails](/guides/failure-and-resume/#cap-what-a-run-may-use) |
| `worktree` | `enabled: true` always uses a worktree and refuses `--no-worktree`. `enabled: false` always works in the checkout and refuses `--branch` and `--from`. Leave it out to let the start decide; the default is a worktree |
| `container` | `enabled`, and `write_back: approve` or `auto`; see [containers](/guides/container-isolation/) |
| `mutates_checkout` | `false` lets several runs work in one checkout at once; see [runs that share a folder](#runs-that-share-a-folder). Default `true`: one run at a time |
| `resource` | A named slot each run holds, such as `resource: build` or `{ name: build, capacity: 3 }`. Starts queue while it is full; `--no-queue` refuses instead |
| `requires` | `[github]` refuses to start or resume a run unless the user it runs as connected a GitHub identity, whoever resumes it. Checked only where users connect their own |
| `observes` | `true` says that the runs watch an item without being a stage of it; see [items and stages](/guides/items-and-stages/) |
| `tags` | Labels. Archon gives them no meaning |
| `display` | Words and pictures for the pack graph. Never changes a run |
| `deprecated` | `{ message }`: each start announces that the workflow will go, with your message |

### Runs that share a folder

`mutates_checkout: false` means two things:

- **On a workflow it is your promise**, and nothing checks it. It lets several runs work in one folder at once, and lets a run in the project's own checkout start on an item with a [landing branch](/guides/items-and-stages/#work-orders-and-links).
- **On a node it is a check** of the whole folder before and after the node. In a shared folder, a file that anything else changes meanwhile, such as another run, also fails the node.

A workflow that writes documents into the project has two ways. Leave the field out, and its runs take turns in the folder. Or set it on the workflow only, and [let one run at a time write each file](/guides/worktrees/#several-runs-in-one-folder). A run in a worktree must end on its own branch, also with the field.

## Node kinds

A node has an `id` and exactly one of these keys:

| Key | What the node does | More |
|---|---|---|
| `prompt` | Runs an agent on this text | [Agent nodes](/guides/agent-nodes/) |
| `command` | Runs an agent on the text of a Markdown file. Takes `with:` | [Commands](/guides/authoring-commands/) |
| `bash` | Runs a shell script. Its stdout is its output | [Script nodes](/guides/script-nodes/) |
| `script` | Runs TypeScript, JavaScript or Python, inline or from a file. Needs `runtime`; takes `deps` and `with:` | [Script nodes](/guides/script-nodes/) |
| `loop` | Repeats a list of nodes until a check passes | [Loops](/guides/loop-nodes/) |
| `wait` | Pauses the run for an answer, a time or an event. A question can [name the files to read](/guides/waits/#name-the-files-to-read) in `artifacts` | [Waits](/guides/waits/) |
| `cancel` | Ends the run as cancelled, with this reason | [Order and conditions](/guides/order-and-conditions/#end-a-run-early) |
| `include` | Puts another workflow's nodes into this run. Takes `with:` and `fan_out` | [Composition](/guides/composition/) |
| `workflow` | Starts another workflow as a child run. Takes `with:` or `input`, `isolation` and `fan_out` | [Composition](/guides/composition/) |

These keys belong to some kinds only. On any other kind they fail the load:

| Key | On | What it does |
|---|---|---|
| `runtime` | `script` | `bun` or `uv` |
| `deps` | `script` | Python packages for `uv` |
| `timeout` | `bash`, `script`, `loop` | Milliseconds. For a loop it limits each `until_bash` check. A `bash` or `script` node without it runs until it ends |
| `on_timeout` | `bash`, `script` | `skip` makes a timed-out node skipped instead of failed |
| `with` | `command`, `script`, `include`, `workflow` | Named values; see [passing data](/reference/variables/#bind-values-with-with) |
| `input` | `workflow` | One text, the child's `$ARGUMENTS`. It also fills the child's [`from: message`](#require-a-message) input |
| `isolation` | `workflow` | `inherit` (default) or `worktree` |
| `fan_out` | `include`, `workflow` | One copy for each item of a list. `items` is a JSON array from a step's output (`items: $files.output`) or a workflow input (`items: $INPUTS.areas`); see [run once per item](/guides/composition/#run-once-per-item-of-a-list) |

## Common node fields

| Field | What it does |
|---|---|
| `id` | Required. Used in `depends_on`, `when` and `$id.output`. Not `INPUTS` |
| `description` | A note for whoever reads the file |
| `display` | `{ label, text }`: the node's name in the pack graph |
| `depends_on` | The nodes that must settle first |
| `when` | A condition. False skips the node; see [order and conditions](/guides/order-and-conditions/) |
| `trigger_rule` | Which results of `depends_on` let the node run. Default `all_success` |
| `output_format` | The JSON Schema of the output, or the name of a shared schema; see [results](/guides/results/) |
| `output_type` | Files the output under a type, so later nodes find it; see [passing data](/reference/variables/#collect-every-output-of-one-type) |
| `retry` | `max_attempts`, `delay_ms`, `on_error`. Without it an agent is retried twice after a dropped connection or timeout, more often at a provider limit, and once when its output does not fit `output_format`; `bash` and `script` run once. See [when a node fails](/guides/failure-and-resume/#retry-a-node) |
| `always_run` | `true` runs the node again on resume, even when it completed before |
| `mutates_checkout` | `false` fails a `prompt`, `command`, `bash` or `script` node that changes tracked files or moves `HEAD`. New files fail it too, except in a run that has a worktree to itself: there they are moved to `$ARTIFACTS_DIR/checkout-scratch/`, and a notice in the run's output and transcript names them |
| `asks` | `true` adds Archon's schema for questions to the node's `output_format`; see [asks](/guides/asks/) |

## Agent node fields

For `prompt` and `command` nodes. [Agent nodes](/guides/agent-nodes/) explains them, and [provider capabilities](/reference/provider-capabilities/) says which provider has what.

| Field | What it does |
|---|---|
| `provider`, `model`, `effort` | What the node runs on; see [models](#providers-and-models) |
| `context` | `fresh`, `shared`, `same`, or `{ resume: <node> }`; see [sessions](/guides/sessions/), also for [what a resume costs on Codex](/guides/sessions/#what-a-resume-costs-on-codex) |
| `persist_session` | `true` continues the node's session in the next run of the same chat |
| `systemPrompt` | Replaces the provider's system prompt |
| `allowed_tools`, `denied_tools` | Limits the provider's tools |
| `mcp` | The MCP servers the node gets: a JSON file |
| `skills` | The skills the node gets |
| `plugins` | The provider plugins the node gets |
| `tools` | Scripts the agent can call as tools |
| `agents` | Sub-agents the agent can start. Claude only |
| `hooks` | Fixed answers to Claude's hook events |
| `settingSources` | Which Claude settings load: a list of `project`, `user` and `local`, or `[]` for none |
| `idle_timeout` | Milliseconds of silence before the node counts as hung. Default 30 minutes |
| `maxBudgetUsd` | A cost cap for this node. Claude only |
| `fallbackModel`, `betas`, `sandbox` | Passed to Claude |
| `pi` | Pi extension settings: `enableExtensions`, `interactive`, `extensionFlags` |

A `loop` takes `provider` and `model` from these fields, as defaults for the nodes inside. `pi`, `allowed_tools`, `denied_tools`, `idle_timeout` and `retry` on a loop do not load: put them on a node inside.

## Keys that are wrong

- **An unknown key is dropped with a warning.** The workflow still loads and runs without it, so `contxt: fresh` does nothing. `archon validate workflows`, `archon workflow list` and `archon workflow run` name the key, and `archon workflow get <id> --verbose` lists the keys a run ignored.
- **A key of another node kind is an error.** So is a loop setting outside `loop:`.
- **An agent field on a node without an agent**, such as `model:` on `bash:`, only warns. So do `retry`, `always_run`, `output_type` and `idle_timeout` on `include:`, and `output_format`, `mcp` and the other agent fields on `loop`.
- A warning belongs to the file that has the key. Validate an included workflow by its own name.

## Inputs and returns

```yaml
name: review-diff
description: Review a diff and say whether it is ready
inputs:
  diff: { required: true, description: The diff to review }
  style: { default: strict }
returns: { node: review, outcome: ready }
nodes:
  - id: review
    prompt: Review this diff in a $INPUTS.style style. $INPUTS.diff
    output_format:
      type: object
      properties:
        ready: { type: boolean }
        notes: { type: string }
      required: [ready, notes]
      additionalProperties: false
```

An input takes these keys:

| Key | What it does |
|---|---|
| `required` | A start without the value is refused before anything runs |
| `default` | The value when none is given: any JSON value. Not with `required: true` |
| `description` | Shown where someone fills it in |
| `from` | `message`: the start's message fills the input; see [below](#require-a-message) |
| `session` | `true`: the input names a node whose session the workflow continues. Only an `include:` can pass it; see [sessions](/guides/sessions/#continue-a-callers-session-in-an-included-workflow) |
| `result_of`, `at`, `history_of`, `reset_on` | Fill the input from earlier runs on the item; see [items and stages](/guides/items-and-stages/) |

An input Archon cannot honour fails the load: an invalid name, a key with a value that does not fit, or `required: true` with a `default`. So does an `inputs:` that is not a mapping. An input without keys is optional: write it as `name:` or `name: {}`.

Give values with `--input name=value` or `--input-file name=path` on a start, or with `with:` on the node that calls the workflow. A name the workflow does not declare is refused. A workflow without `inputs:` accepts names it does not declare, except a value from an event or from `trigger fire --input` or `--inputs`, which it refuses unless the name is a [pack setting](/guides/workflow-packs/#settings). With `inputs:`, a `$INPUTS.<name>` anywhere in the workflow or its command files that is neither declared nor bound by the node's own `with:` is refused when the workflow loads. A declared input without a value fails the node that reads it. `--input`, `--input-file`, `trigger fire --inputs` and `runStart` take only a name that starts with a letter or `_` and then has letters, digits, `_` and `-`; any other name is refused before the start is recorded. Read a value as [`$INPUTS.<name>`](/reference/variables/).

`returns: <node>` names the node whose output is the workflow's result. The longer form also says what Archon reads from it: `{ node, outcome, ends, stops, asks, names, options, other, waits, summary }`. [Results](/guides/results/#give-the-workflow-a-result) explains `node` and `outcome`, [asks](/guides/asks/) `asks`, `names`, `options` and `other`, and [items and stages](/guides/items-and-stages/) the rest.

### Require a message

A workflow that works on what its operator writes can refuse a start without it:

```yaml
name: fix
description: Fix a bug
inputs:
  task: { required: true, from: message, description: The bug to fix }
nodes:
  - id: fix
    prompt: Fix this bug. $INPUTS.task
```

A start without a message is refused before anything runs, and the refusal repeats the `description`. This holds for every way to start: the command line, HTTP, the console, chat, a trigger rule, a child run and a restart. `archon workflow list` and the console show that a message is needed. `archon validate workflows` gives an error for a pack's rule that never fills the input, and a warning for a `workflow:` node that does not.

- **Read `$INPUTS.<name>`, not `$ARGUMENTS`.** The input can also be given directly, with `--input task=...`, by a trigger rule or with `with:`. `$ARGUMENTS` is empty then.
- **Give the message or the input, not both.** A start with both is refused.
- **Blank text counts as missing**, whichever way it is given.
- Without `required: true` the message is optional, and a `default` stands in for a missing one.
- One input takes the message.
- On a `workflow:` node the message is `input:`, or the item of a `fan_out`. When `with:` or `fan_out.as` already names the input, that value counts.
- An `include:` has no message. Fill the input through `with:`; a missing or blank value fails the load. To pass your own message on, declare a `from: message` input too and pass `$INPUTS.<name>`. Text that only turns out blank when the run starts is not checked again.

A run that the assistant starts from a console chat message gets a copy of each file sent with it, in `$ARTIFACTS_DIR/message-files/`. The message, and the input it fills, end with that folder and the file names. Files alone do not count as a message. A start whose files cannot be copied fails. A [restart](/guides/stop-and-resume/) gets its own copies.

## Providers and models

Archon takes `provider`, `model` and the options from the first of these that sets them: the node, the workflow, your config, the provider's own default.

`model:` takes one of four forms:

- **A tier:** `small`, `medium` or `large`. Claude and Codex have built-in tiers; for another provider set `tiers:` in your config. Use tiers in a workflow that others will run.
- **An alias:** `@reviewer`, from `aliases:` in your config. It fails where it is not defined.
- **A list that ends in a tier or model id:** `['@reviewer', medium]`. The first alias that is defined wins, so this works everywhere.
- **A model id of the provider,** passed on as it is. Archon does not check it: a wrong one fails the node. Set `provider:` beside it.

A tier or alias brings its own provider. When that differs from the node's `provider:`, the tier or alias wins, with a warning.

`effort` is `minimal`, `low`, `medium`, `high`, `xhigh`, `max`, `ultra` or `persistent`. A provider without a level uses the nearest weaker one it has. A run is refused when the provider says that the model does not offer the level.

A workflow that names a provider you did not install still loads and validates with a warning. A run of it is refused before the first node.
