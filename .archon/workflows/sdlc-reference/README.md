# SDLC reference pack

This pack shows how to build a workflow pack on Archon. Read it in one sitting, then build your own for whatever job you have. Every part is here because the pack needs it, and each engine feature is shown once.

It also works: it turns a labelled issue into a merged pull request. But it is a reference, not the factory we recommend running.

- **For a software factory**, use [archon-software-factory](https://github.com/dynamous-community/archon-software-factory), the pack we develop and run every day.
- **For the older queue-based `sdlc` pack** that Archon bundled up to 0.21, install its frozen copy:

  ```bash
  archon plugin add Wirasm/archon-sdlc-pack
  ```

An **operator** is whoever runs the pack: a person, or more often that person's agent.

## The idea

**YAML coordinates. Code computes. Agents judge.**

- A **stage** is one workflow. It does one job on one **item** (here an issue, `issue-<number>`) and ends with an **outcome**.
- A **binding** says which stage an outcome starts. The stages do not know each other.
- An agent does what needs judgment. A script does what has one right answer.
- A stage never waits. When a decision is not its own, it ends and leaves an **ask** on the item; the answer starts the next run.

## The stages

| Workflow | What it does | Ends with |
|---|---|---|
| [`sdlc-triage`](triage/sdlc-triage.yaml) | Checks the issue against the code and decides what it needs next. | `plan`, `build`; `questions`, `blocked`, `close` (done for now); `ask`; `not_triaged` |
| [`sdlc-plan`](plan/sdlc-plan.yaml) | Chooses the approach and writes the steps. Finds the cause of a bug first. | `planned`; `ask` |
| [`sdlc-build`](builder/sdlc-build.yaml) | Builds the change and opens a draft pull request. Fixes it when it comes back. | `built`; `replan`; `ask` |
| [`sdlc-review`](review/sdlc-review.yaml) | Two reviewers in parallel, then a verdict posted on the pull request. | `approve`; `return`; `replan`; `ask` |
| [`sdlc-land`](land/sdlc-land.yaml) | A script reads the facts, an agent judges the rest, a script merges. | `merged`; `waiting`; `return`; `ask` |

```text
label sdlc-triage -> triage -plan-> plan -planned-> build -built-> review -approve-> land -merged-> done
                       triage -build-> build                       small, specified work skips the plan
review -return-> build    land -return-> build                     the same builder fixes it
build -replan-> plan      review -replan-> plan                    the plan itself was wrong
land -waiting-> (its checks finish) -> land
```

## How the stages connect

[`.pack/pack.yaml`](.pack/pack.yaml) holds all of it:

- **A label starts the work.** `triage-on-label` starts triage when someone adds the label `sdlc-triage` to an issue. An issue nobody labelled reaches no agent.
- **An outcome starts the next stage.** `build-after-plan` starts the build when a plan ends `planned` (`run_ended`).
- **An answer starts a stage.** `plan-after-answers` starts the plan again with the answer as a decision made (`asks_settled`). Review and land declare fixed options, and the chosen option picks the stage: `send-back` the builder, `take-as-is` or `land` the land stage, `stop` nothing.
- **An event starts a stage that waited for it.** Land ends `waiting` while checks run and holds nothing. `land-after-checks` starts it again when the checks at that commit finish (`wake`).
- **The change stays on one branch.** Each stage starts in the checkout the one before it left (`checkout: ended-run`).
- **Every way back has a limit.** A review may return a change three times, counted again after a new plan, and each stage may ask for a new plan once. Past a limit nothing starts, and `archon workflow attention` lists the item.
- **One landing at a time.** The `sdlc-land` resource has one slot.

`archon pack graph sdlc-reference` draws the stages and arrows.

## Read one stage: land

Open [`land/sdlc-land.yaml`](land/sdlc-land.yaml). It is the only stage with code, because a wrong merge cannot be taken back. Its four nodes:

1. **`validate`** (`bash:`) runs the project's own command, only when the project sets one: `when: "$INPUTS.validate_command != ''"`. The exit code is the answer.
2. **`gate`** (`script:`) reads the pull request, its checks and its reviews, and says `ready`, `blocked`, `waiting` or `merged`. When only the checks are left to read, it takes the pull request out of draft and its `retry` reads again, because many projects run checks only then. [`land/scripts/gate.ts`](land/scripts/gate.ts) does the reading. The rule is the pure function in [`.shared/gate.ts`](.shared/gate.ts), so [`gate.test.ts`](land/gate.test.ts) checks it without a forge or a model.
3. **`judge`** (`command:`) is the agent. It reads what a script cannot decide: whether an open thread raises a real defect, whether the change caused a failed check, and what the land policy says. When the gate leaves nothing to judge, its `when:` skips it and no model is paid.
4. **`finish`** (`script:`) acts. It merges at exactly the commit the gate read. The function `next`, beside `decide`, refuses a `merge` the gate did not find ready.

When a change is not proved, say because a check failed in code it does not touch, the agent asks. The run's result carries the `problems` it asked about. An operator who answers `land` accepts the unproved checks among them at that commit, and the next gate lets them pass. A check that failed since, or ran again, is a new problem and blocks. A conflict, a wrong base branch, a missing review or, where CI is the proof, a CI run waiting for approval always blocks. The function `decide` says all of this in one place.

Around the nodes:

- **`inputs`**: `history_of: sdlc-review` gives every review of the item, with its asks and their answers. No binding passes it along.
- **`returns`**: which node's output is the result, which field is the outcome, where the asks and waits are, and which outcome finishes the item (`ends: [merged]`).
- **`output_format`** on each node: the engine checks the shape, so `$gate.output.state` is a value to route on, not prose.

Then read [`builder/sdlc-build.yaml`](builder/sdlc-build.yaml) for a stage that is one agent, which most stages should be.

## Features and where to find them

| Feature | Where |
|---|---|
| A label, an outcome, an answer or an awaited event starts a stage | `event`, `run_ended`, `asks_settled` and `wake` in `.pack/pack.yaml` |
| Limits on the ways back; one run at a time | `limit`, `resource` and `capacity` in `.pack/pack.yaml` |
| A typed project setting | `validate_command` in `.pack/pack.yaml` |
| The forge operations a pack needs, checked before a run | `forge` in `.pack/pack.yaml` |
| An earlier stage's result as an input | `result_of` in plan |
| Every earlier round, since the last plan | `history_of` and `reset_on` in review |
| Outcomes that finish the item | `returns.ends` in triage and land |
| Outcomes meant to stop it | `returns.stops` in every stage |
| Fixed options for every ask | `returns.options` in review and land |
| One agent session across rounds | `context: same` in build |
| Parallel nodes and a join | `code`, `tests` and `verdict` in review |
| An output shape two nodes share | `.shared/schemas/findings.yaml` in review |
| A conditional node, and reading past a skipped one | `when:`, `trigger_rule` and `if_skipped` in land |
| A shell node, script nodes and a retry | `validate`, `gate` and `finish` in land |
| A wait that holds nothing | `returns.waits` in land |
| A dry run with stubbed agents | [`land/fixtures/`](land/fixtures) |
| A model alias with a tier to fall back to | `model: ['@planner', large]` in plan |

## Settings and policy

A value that must be exact is a setting. The pack has one, for a project without CI, in `.archon/packs/sdlc-reference.yaml`:

```yaml
settings:
  validate_command: make test   # empty, the default: the pull request's own checks prove the change
```

Land it on the base branch. A run in a worktree, as every stage is, reads the settings there as it starts, with the uncommitted files of your checkout on top. So a new value counts for open pull requests too, and a change that edits the file is judged by the old value until it lands.

Everything else a project has an opinion about is text an agent reads. A stage reads the pack's default in [`.shared/policy/`](.shared/policy), then the project's `.archon/sdlc/policy/<name>.md`, which adds to it and wins where they conflict. The stages that judge a change, review and land, read the project's `review.md` and `land.md` from the base branch, so a change cannot loosen the policy it is judged by. The project's other files are read in the stage's own checkout:

| Policy | Read by | Says |
|---|---|---|
| [`triage.md`](.shared/policy/triage.md) | triage | when an issue is ready, how it is routed, when triage may close it |
| [`review.md`](.shared/policy/review.md) | build, review | what sends a change back and what is only a note |
| [`land.md`](.shared/policy/land.md) | land | which merges happen without asking (by default, none) |
| [`asks.md`](.shared/policy/asks.md) | every stage | how a question to an operator is written |

## Run it

From a clone of the repository the pack works on. If you are an agent doing this for someone, ask before anything that starts a run, registers bindings or writes to the repository or its tracker.

### 1. Check Archon and the forge

```bash
archon ai default claude      # or codex, or pi: the agent that runs the stages
archon doctor
archon validate workflows --all    # --all: the pack is bundled with Archon
```

A forge plugin serves the repository's host. For github.com:

```bash
archon plugin add coleam00/Archon/plugins/forge-github
```

**No CI?** The land stage merges what the pull request's checks prove. A project whose checks do not build or test the change sets [`validate_command`](#settings-and-policy) now; otherwise every landing ends in an ask that says so. The setting comes from the base branch, so a change cannot replace the command. It can still change what the command runs, such as a Makefile or the tests, so review looks at those.

### 2. Run one issue by hand

```bash
archon project add --path .
archon workflow run --workflow sdlc-triage --project <project> --item issue-<n> --input issue=<n>
archon item get --project <project> --item issue-<n>
```

Start each next stage the same way. Review and land work on the build's branch: add `--adopt <build run id>`. When land ends `waiting`, run it again once the checks have finished. A stage started by hand gets no earlier answers or returned report: pass them with `--input answers=...` and, to the build, `--input returned=...`, or register the bindings, which do. See and answer what a stage asks:

```bash
archon workflow attention
archon workflow answer --ref ask:<id> --choose <option>
```

### 3. Let it run by itself

```bash
archon pack bindings sdlc-reference --repo github.com/<owner>/<name> --labellers <your login> --apply
archon trigger check
archon workflow wake schedule install
```

The first command registers the bindings and a GitHub source that is polled. `--labellers` limits who can start work with the label. The last one installs the job that polls and starts what is due; a running `archon serve`, or `archon workflow wake --watch` in a terminal, does the same.

Then create the label once and put it on an issue:

```bash
gh label create sdlc-triage
gh issue edit <n> --add-label sdlc-triage
```

Triage starts within about a minute. A label that was on an issue before the first poll starts nothing: take it off and add it again.

### 4. Choose models (optional)

Each agent names an alias and a tier to fall back to, so nothing needs setting. To choose one:

```bash
archon ai alias set @planner claude opus --effort high
```

The aliases are `@triage`, `@planner`, `@implementer`, `@review` and `@merge`. `archon pack graph sdlc-reference` shows the model each one runs on and what set it.

## Build your own

A pack is a folder. The engine finds it by this layout:

```text
.archon/workflows/<pack>/
  .pack/pack.yaml            settings, forge needs, bindings
  .shared/                   policy, schemas and code the stages share
  <stage>/<workflow>.yaml    one workflow in each folder
  <stage>/commands/*.md      its prompts, as `command: <name>`
  <stage>/scripts/*.ts       its scripts, as `script: <name>`
  <stage>/fixtures/          its dry runs
  <stage>/*.test.ts          tests of its code
```

Here is a whole pack for another job. A command finds broken links in the documentation, and an agent fixes them:

```yaml
# .archon/workflows/links/check/links-check.yaml
name: links-check
description: Check the documentation for broken links. Ends `clean` or `broken`.
mutates_checkout: false
returns: { node: check, outcome: outcome, ends: [clean] }
nodes:
  - id: check
    bash: |
      if make check-links > "$ARTIFACTS_DIR/links.txt" 2>&1
      then outcome=clean; else outcome=broken; fi
      printf '{ "outcome": "%s", "report": "%s" }' "$outcome" "$ARTIFACTS_DIR/links.txt"
    output_format:
      type: object
      properties:
        outcome: { type: string, enum: [clean, broken] }
        report: { type: string }
      required: [outcome, report]
```

```yaml
# .archon/workflows/links/fix/links-fix.yaml
name: links-fix
description: Fix the broken links the last check found and commit the fix.
model: small
inputs:
  check: { result_of: links-check }
returns: { node: fix, outcome: outcome, ends: [fixed], stops: [stuck], summary: summary }
nodes:
  - id: fix
    prompt: |
      The last link check returned $INPUTS.check. Read its report, fix each broken link in
      the documentation, run `make check-links` again and commit the fix. End `fixed` when it
      passes and `stuck` when a link has no right target you can find.
    output_format:
      type: object
      additionalProperties: false
      properties:
        outcome: { type: string, enum: [fixed, stuck] }
        summary: { type: string }
      required: [outcome, summary]
```

```yaml
# .archon/workflows/links/.pack/pack.yaml
bindings:
  fix-after-check:
    workflow: links-fix
    resource: links
    overlap: queue
    run_ended: { workflow: links-check, outcome: broken }
```

Check it before it spends anything, then run it on an item:

```bash
archon validate workflows
archon pack graph links
archon workflow dry-run links-fix --stubs-init stubs.yaml
archon workflow dry-run links-fix --stubs stubs.yaml
archon workflow try --workflow links-check --project <project> --item links-1
```

`workflow try` reads the files as they are. A real run reads the workflows on the remote's base branch, with your uncommitted files on top; it does not see a commit you have not pushed there. So land the pack, then register its binding, and a broken link starts the fix:

```bash
archon pack bindings links --repo github.com/<owner>/<name> --apply
```

Grow it from there. The questions to ask, in order:

1. **What is the item, and what are the outcomes?** Each stage is one job that ends in a named outcome. Add a stage only for a new job.
2. **What follows each outcome?** Bind it, list it in `ends`, or list it in `stops` and let it show in attention. Give every way back a `limit`.
3. **Who decides?** Start with an agent. Use a script where there is one right answer and a mistake is costly. Leave an ask where the decision is the operator's.
4. **What will each project want different?** Put opinions in policy text, exact values in settings.

### Start from a copy of this pack

```bash
git clone --depth 1 https://github.com/coleam00/Archon.git archon-source
cp -R archon-source/.archon/workflows/sdlc-reference .archon/workflows/<your-pack>
```

Rename the workflows, their YAML files and the resources first, also in `.pack/pack.yaml`. A project file replaces the bundled one of the same file name, and two different files with one workflow name do not load (`Duplicate workflow name`). Then change the prompts, where most of what you need is a sentence. `bun test ./.archon/workflows/<your-pack>` runs the gate's test and `archon workflow test .archon/workflows/<your-pack>` the dry runs.

How this pack is written, and why, is in [`CONSTITUTION.md`](CONSTITUTION.md).
