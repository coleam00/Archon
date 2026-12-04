# SDLC reference pack

This pack shows how to build a workflow pack on Archon. It is small enough to read in
one sitting, and every part of it is there to teach one engine feature or one prompt
habit you can reuse.

It also works: it turns a labelled issue into a merged pull request. But it is a
reference implementation, not the factory we recommend running out of the box. Copy it
and adapt it to build your own workflows or your own factory.

- **For a software factory**, use
  [archon-software-factory](https://github.com/dynamous-community/archon-software-factory).
  It is the actively developed factory pack, maintained daily by Rasmus Widing.
- **For the queue-based SDLC pack** that shipped with Archon up to 0.18.0, install
  [Wirasm/archon-sdlc-pack](https://github.com/Wirasm/archon-sdlc-pack).

An **operator** is whoever runs the pack: a person, or more often that person's agent.

## The stages

Each stage is one workflow with one agent prompt. It works on the issue's item,
`issue-<number>`, and ends with an outcome. When a decision belongs to an operator, it
ends with an ask on the item instead of waiting.

| Workflow | What it does | Ends with |
|---|---|---|
| [`archon-triage`](triage/archon-triage.yaml) | Checks the issue against the code and decides what it needs next. May ask its author questions or close a duplicate. | `plan`, `build`; `questions`, `blocked`, `close` (the item is done for now); `ask`; `not_triaged` |
| [`archon-plan`](plan/archon-plan.yaml) | Chooses the approach and writes the steps and how to prove them. Finds the cause of a bug first. | `planned`; `ask` |
| [`archon-build`](builder/archon-build.yaml) | Builds the change, pushes it and opens a draft pull request. Fixes it when it comes back. | `built`; `replan`; `ask` |
| [`archon-review`](review/archon-review.yaml) | Two reviewers in parallel, one for the code and one for the tests, then a verdict posted on the pull request. | `approve`; `return`; `ask` |
| [`archon-land`](land/archon-land.yaml) | Checks the pull request, its checks and its threads now, and merges it, sends it back, or asks. | `merged`; `return`; `ask` |

```text
label archon-triage → triage ─plan→ plan ─planned→ build ─built→ review ─approve→ land ─merged→ done
                      triage ─build→ build          (small, specified work skips the plan)
                                     build ─replan→ plan
                     review ─return→ build,  land ─return→ build
```

## How the stages connect

The workflows know nothing about each other. [`.pack/pack.yaml`](.pack/pack.yaml)
connects them with bindings:

- **A label starts the work.** `triage-on-label` starts triage when someone adds the
  label `archon-triage` to an issue. Only someone with triage rights on the repository
  can add a label, so an issue nobody labelled reaches no agent.
- **An outcome starts the next stage.** `build-after-plan` starts `archon-build` when a
  plan run ends `planned`. These are `run_ended` bindings.
- **An answer starts a stage.** When an operator answers a stage's ask, an
  `asks_settled` binding starts that stage again with the answer as a decision made
  (`plan-after-answers`). Review and land declare fixed options under
  `returns.options`, and the option the operator picks chooses the stage:
  `send-back` starts the builder, `take-as-is` starts land, `land` merges, `stop`
  starts nothing.
- **The change stays on one branch.** From build on, each stage starts in the checkout
  the stage before it left (`checkout: ended-run`).
- **A change goes back at most three times** from each of review and land, counted
  again after a new plan (`limit: { starts: 3, reset_on: archon-plan }`). Past the
  limit the engine starts nothing and `archon workflow attention` lists the item, so an
  operator decides.
- **Land runs one change at a time.** Every binding holds a resource named
  `sdlc-<stage>`, and `sdlc-land` has one slot, so each change is judged against a
  branch that already has the one before it.

`archon pack graph sdlc-reference` draws the stages and the arrows between them.

## Read one stage: build

Open [`builder/archon-build.yaml`](builder/archon-build.yaml) beside
[`builder/commands/build.md`](builder/commands/build.md). Everything the stage does is in
those two files.

- **`model: ['@implementer', large]`**: an alias the operator can define, falling back
  to the `large` tier. The pack never names a model or a provider.
- **`inputs`**: `issue` and the repository come from the binding. `answers` is every
  answer on the item. `returned` is what the stage that sent the change back returned.
  `plan` and `triage` are `result_of` inputs: the engine reads what those stages
  returned on this item, so no binding has to carry it.
- **`returns`**: the run's result is the `build` node's output. Its `outcome` is what
  the bindings route on; `asks` is where its questions are; `summary` is what an
  operator sees.
- **`context: same`**: the build node continues the session it last had on this item,
  so a fix starts with everything the builder already learned.
- **`output_format`**: the shape the agent must answer in. The engine checks it, so a
  run never ends with an outcome no binding knows.
- **The prompt** reads its inputs as `$INPUTS.<name>`, the base branch as
  `$BASE_BRANCH`, its reports directory as `$ARTIFACTS_DIR` and the pack's own folder as
  `$PACK_DIR`. It calls the forge through `archon forge`.

Then read [`review/archon-review.yaml`](review/archon-review.yaml) for parallel nodes,
`depends_on` and one node reading another's output (`$code.output`).

## Engine features and where to find them

| Feature | Where |
|---|---|
| A label starts a stage | `triage-on-label` in `.pack/pack.yaml` |
| An outcome starts the next stage | every `run_ended` binding |
| An answer starts a stage, chosen by option | `asks_settled` bindings; `returns.options` in review and land |
| A stage reads an earlier stage's result | `result_of` inputs in plan, build, review, land |
| Outcomes that finish the item | `returns.ends` in triage and land |
| A stage that only reads the checkout | `mutates_checkout: false` in triage, plan, review, land |
| One agent session across rounds | `context: same` in build |
| Parallel nodes and a join | `code`, `tests` and `verdict` in review |
| One node reading another's output | `$code.output` in `review-verdict.md` |
| Round limits | `limit` on the bindings back to build |
| One run at a time | `resource` and `capacity: 1` on the land bindings |
| A typed project setting | `ci` under `inputs` in `.pack/pack.yaml` |
| The forge operations a pack needs | `forge` in `.pack/pack.yaml` |

## Settings and policy

The pack has one setting, in the project's `.archon/packs/sdlc-reference.yaml`:

```yaml
settings:
  ci: forge   # forge: the pull request's checks prove it. none: land runs the full validation itself.
```

Everything else a project has an opinion about is policy text. A stage reads the pack's
default in [`.shared/policy/`](.shared/policy), then the project's
`.archon/sdlc/policy/<name>.md`, which adds to it and wins where they conflict:

| Policy | Read by | Says |
|---|---|---|
| [`triage.md`](.shared/policy/triage.md) | triage | when an issue is ready, how it is routed, when triage may close it |
| [`land.md`](.shared/policy/land.md) | land | which merges happen without asking (by default, none) and how they merge |
| [`asks.md`](.shared/policy/asks.md) | every stage | how a question to an operator is written |

## Run it

From a clone of the repository the pack works on. If you are an agent doing this for
someone, ask before anything that writes to the tracker or the repository, starts a run,
or registers a binding.

### 1. Check Archon and the forge

```bash
archon doctor
archon validate workflows
archon plugin list
```

`validate workflows` lists the five `archon-*` workflows as valid. A forge plugin must be
installed for the repository's host. For github.com:

```bash
archon plugin add coleam00/Archon/plugins/forge-github
```

The pack acts as the account its credential resolves to (on GitHub: `GH_TOKEN`, then
`GITHUB_TOKEN`, then the `gh` login). The engine checks the operations under `forge:` in
`.pack/pack.yaml` before each run starts.

### 2. Run one issue by hand

Every stage runs by hand on an item:

```bash
archon workflow run archon-triage --item issue-<n> --input issue=<n>
archon workflow runs --item issue-<n>
```

Without bindings, start each next stage the same way. A stage that continues the change
runs on its branch: add `--branch <head-branch>`. Answer what a stage asks:

```bash
archon workflow attention
archon workflow answer --ref ask:<id> --choose <option>
```

### 3. Install the bindings

```bash
archon pack bindings sdlc-reference --repo github.com/<owner>/<name>
```

This writes one file per binding and prints what to do with each: `archon trigger add
<file>` for each run-ended and asks-settled file, and where the label binding goes. Then
`archon trigger check` reports any problem. An install that receives no webhooks reads
labels by polling: `archon workflow wake schedule install` keeps it running.

### 4. Choose the models (optional)

Nothing needs setting for a first run. Each agent names an alias that falls back to a
tier: `@triage`, `@planner`, `@implementer`, `@review`, `@merge`.

```bash
archon ai tier list
archon ai alias set @planner claude opus --effort high
```

## Copy it and make it yours

Copy this folder into your project as `.archon/workflows/<your-pack>/`; your copy runs as
a project pack under that name. Then:

1. **Rename the workflows.** A `run_ended` binding matches the ended run's workflow name,
   so two packs with a stage named `archon-plan` on one install would start each
   other's stages. Use your own prefix, and rename the resources too.
2. **Change the prompts first.** The prompts carry the judgment, and most changes a
   project needs are a sentence in a prompt or a line of policy.
3. **Add a stage only for a new job.** A stage is one job an agent can do in one run.
   Give it an outcome, wire it with a binding, and give every way back a `limit`.
4. **Put opinions in policy text**, and typed settings only where a value must be
   exact.
5. **Write a script only where an agent cannot do the job**, such as reading a plain
   fact at a boundary. This pack has none.

How the pack is written, and why, is in [`CONSTITUTION.md`](CONSTITUTION.md).
