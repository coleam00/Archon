---
title: Build your first workflow
description: Read this when you write your first workflow, and want to check every route before it spends a token.
category: getting-started
audience: [user, operator]
sidebar:
  order: 7
---

In this tutorial you build `build-change`, a workflow that takes a brief for a small change to your repository. It has an agent plan the change, waits for your approval, has an agent implement the plan, runs your tests, and has a fresh agent fix the code if they fail.

You need Archon with a provider, and a git repository that has a test command and is registered as a project. The [quick start](/getting-started/quick-start/) gets you there.

## Who does what

**YAML coordinates. Code computes. Agents judge.**

- **Agents judge.** Planning, implementing and working out why a test fails need judgment, so each is an agent node. When a later node needs an agent's decision, the agent returns a small typed result through `output_format`, never prose for code to parse.
- **Scripts give facts.** Whether the tests pass is a fact, so a script runs the test command and reports the result.
- **YAML coordinates.** The file holds the order, the pause and the conditions.

## Lay out the workflow folder

A workflow lives in its own folder under `.archon/workflows/<pack>/<workflow>/`, with the commands and fixtures it uses beside it. Create this layout in your repository:

```text
.archon/workflows/my-team/build-change/
├── build-change.yaml
├── commands/
│   └── fix-tests.md
└── fixtures/
```

`my-team` is the pack name; choose your own. `build-change.yaml` finds a command or script in its own `commands/` and `scripts/` folders first, then in the pack's `.shared/commands/` and `.shared/scripts/`.

## Give the worktree its packages

A run works in a new git worktree, which has only tracked files. Without installed packages the tests fail there, and the workflow would pay an agent to fix code that is not broken. Name the install command in `.archon/config.yaml`:

```yaml
worktree:
  postCreate: [npm ci]      # whatever installs your project's packages
```

[Where a run works](/guides/worktrees/#give-a-new-worktree-what-git-does-not-have) also shows how to copy an `.env`.

## Write a command

A command is a Markdown file of instructions for an agent. Use one when the instructions are long, or when several nodes share them. Create `commands/fix-tests.md`:

```markdown
---
description: Find why the tests fail after a change and fix the cause
---

# Fix failing tests

The change described in $ARTIFACTS_DIR/plan.md was implemented, and the
project's tests now fail. The test output is:

$INPUTS.test_output

Decide whether the failure comes from the change or from a test that the plan
says should change. Fix the cause, not the symptom: do not delete or skip a
test to make it pass. Run the tests again, then commit the fix.
```

`$ARTIFACTS_DIR` is a directory Archon creates for each run, outside your repository. `$INPUTS.test_output` is a value the workflow passes to this command.

## Write the workflow

Create `build-change.yaml`:

```yaml
name: build-change
description: |
  Plan a change from a brief, wait for you to approve the plan, implement it,
  run the tests, and fix the code if they fail.
  Use when: you have a small, well-described change for this repository.
inputs:
  test_command:
    default: npm test
    description: the command that runs this project's tests

nodes:
  - id: plan
    prompt: |
      Read the brief below and the code it touches. Write an implementation
      plan to $ARTIFACTS_DIR/plan.md: the files you will change, the approach,
      and how you will know it works. Do not change any files yet.

      Brief:
      $ARGUMENTS
    output_format:
      type: object
      properties:
        summary: { type: string }
      required: [summary]
      additionalProperties: false

  - id: approve-plan
    depends_on: [plan]
    wait:
      attention: |
        $plan.output.summary

        Read the full plan with `archon workflow artifacts <run-id> plan.md`.
        Approve to implement it, or reject with what to change.
      form: approval

  - id: stop
    depends_on: [approve-plan]
    when: "$approve-plan.output.decision == 'reject'"
    cancel: The plan was rejected.

  - id: implement
    depends_on: [approve-plan]
    when: "$approve-plan.output.decision == 'approve'"
    prompt: |
      Implement the plan in $ARTIFACTS_DIR/plan.md. Reviewer notes, if any:
      $approve-plan.output.text
      Commit your changes with a clear message.

  - id: test
    depends_on: [implement]
    runtime: bun
    script: |
      const run = Bun.spawnSync(['sh', '-c', process.env.INPUTS_TEST_COMMAND ?? '']);
      const output = (run.stdout.toString() + run.stderr.toString()).slice(-4000);
      console.log(JSON.stringify({ passed: run.exitCode === 0, output }));
    output_format:
      type: object
      properties:
        passed: { type: boolean }
        output: { type: string }
      required: [passed, output]
      additionalProperties: false

  - id: fix
    depends_on: [test]
    when: "$test.output.passed == false"
    command: fix-tests
    context: fresh
    with:
      test_output: $test.output.output
```

- **`plan`** is an agent node. `$ARGUMENTS` is the brief you pass to the run. `output_format` makes the agent return JSON that matches the schema; the node fails if it keeps returning anything else.
- **`approve-plan`** pauses the run until someone answers. `form: approval` means the answer is `approve` or `reject`, plus optional text. A paused run holds no process, so you can answer days later.
- **`stop`** cancels the run when you reject. A rejection is an answer, not a cancellation, so the workflow says what happens next.
- **`implement`** runs only after an approval. `$approve-plan.output.text` passes on your notes.
- **`test`** is a script node. It runs the command from the `test_command` input and prints JSON. `output_format` on a script checks its stdout: output that does not match fails the node.
- **`fix`** runs only when `test` reports a failure. `with:` binds the test output to the command's `$INPUTS.test_output`. `context: fresh` starts a new session, so the agent works from the real output instead of what the implementer believed it wrote.

## Validate it

```bash
archon validate workflows build-change
```

```text
  build-change                             ok

Results: 1 valid, 0 with errors
```

Validation reports a misspelt key, a `when:` that reads a field the producer never declares, a command file that does not exist, and a key that the node's kind cannot use. For example, `timeout:` on a prompt node fails:

```text
ERROR [validation_error] DAG node validation failed: Node 'plan': 'timeout' is only supported on bash, loop, loop_group or script nodes, not on prompt nodes.
```

## Dry-run it with stubs

A dry run walks the graph with outputs you supply. It calls no model, runs no script and creates no run. Generate a stub file with one entry for each node that needs one:

```bash
archon workflow dry-run build-change --stubs-init stubs.yaml
```

Edit the values to describe the route you want to see. This one makes the tests fail:

```yaml
plan: { summary: "Add a --version flag that prints the version from package.json." }
implement: "Added the flag and a test."
test: { passed: false, output: "version.test.ts: expected 1.2.0, got undefined" }
fix: "Read the version from package.json at startup."
```

The scaffold leaves out the pause. A stub for that node stands in for your answer, so add one:

```yaml
approve-plan: { decision: approve, text: "" }
```

```bash
archon workflow dry-run build-change --stubs stubs.yaml --message "Add a --version flag"
```

The trace prints a status line for each node, with its resolved text and output below it. The status lines are:

```text
STUBBED   plan (prompt)
STUBBED   approve-plan (wait) — answered by stub
SKIPPED   stop (cancel) — when_condition (condition: $approve-plan.output.decision == 'reject')
STUBBED   implement (prompt)
STUBBED   test (script)
STUBBED   fix (command)
Simulation outcome: completed
```

Without the stub for `approve-plan`, the simulation ends there with `Simulation outcome: paused`, as a real run would.

A dry run checks the wiring: routes, conditions and substitution, not what a model will write. To run the `test` script for real while the agents stay stubbed, delete its stub and add `--exec-code --input test_command="npm test"`.

## Keep the routes as fixtures

A fixture is a stub file with an expected result, saved in the workflow's `fixtures/` folder. Add one for each route, so a later edit that breaks a route fails a test.

`fixtures/approved.stubs.yaml`: the tests pass, so `fix` must not run.

```yaml
# The tests pass, so `fix` is skipped. It has no stub, so the fixture fails if it runs.
plan: { summary: "Add a --version flag that prints the version from package.json." }
approve-plan: { decision: approve, text: "" }
implement: "Added the flag and a test."
test: { passed: true, output: "12 pass, 0 fail" }
fixture:
  expect: completed
  reached: [implement, test]
```

`fixtures/red.stubs.yaml`: the tests fail, so `fix` runs and receives the test output.

```yaml
# The tests fail, so `fix` runs and receives the test output.
plan: { summary: "Add a --version flag that prints the version from package.json." }
approve-plan: { decision: approve, text: "" }
implement: "Added the flag."
test: { passed: false, output: "version.test.ts: expected 1.2.0, got undefined" }
fix: "Read the version from package.json at startup."
fixture:
  expect: completed
  reached: [fix]
  resolved-text-contains:
    fix: "expected 1.2.0, got undefined"
```

`fixtures/rejected.stubs.yaml`: you reject the plan, so the run is cancelled before any code changes.

```yaml
# You reject the plan: the run is cancelled before any code changes.
# `implement` has no stub, so the fixture fails if it runs.
plan: { summary: "Rewrite the CLI parser." }
approve-plan: { decision: reject, text: "Too broad. Only add the flag." }
fixture:
  expect: cancelled
  reached: [stop]
```

`expect` is how the simulation ends: `completed`, `failed`, `paused` or `cancelled`. `reached` lists nodes that must run. `resolved-text-contains` checks what text reached a node. A node that the route reaches without a stub fails the fixture, so leaving out the stub for `fix` in `approved` is what proves that `fix` stays skipped.

```bash
archon workflow test build-change
```

```text
✔ my-team/build-change/fixtures/approved.stubs.yaml → build-change
    Simulation outcome: completed
    Authored outcome: none
✔ my-team/build-change/fixtures/red.stubs.yaml → build-change
    Simulation outcome: completed
    Authored outcome: none
✔ my-team/build-change/fixtures/rejected.stubs.yaml → build-change
    Simulation outcome: cancelled
    Authored outcome: none

3 passed, 0 failed
```

Run it after every edit to the workflow, and in CI. [Test a workflow](/guides/testing-workflows/) has the other fixture keys.

## Run it with a real brief

The run is only as good as [its brief](/getting-started/quick-start/#the-input-is-the-contract). Use the project name that `archon project list` shows:

```bash
archon workflow run --workflow build-change --project your-project --branch feat/version-flag --input test_command="npm test" --message "$(cat <<'BRIEF'
Problem: the CLI has no way to print its version, so bug reports never say
which release they were filed against.

Outcome: `mycli --version` prints the version from package.json and exits 0.

Invariants: no new dependency; every other flag behaves as before.

Acceptance: a test runs `mycli --version` and checks the output.
BRIEF
)"
```

The run reads the workflow from the project's base branch with your checkout's uncommitted files on top, so you can run it before you commit it. Its edits stay on the branch `feat/version-flag`.

The command follows the run. At the pause it prints the question with the commands that answer it, and exits 0. Read the plan and answer:

```bash
archon workflow attention                       # paused runs that need you, with their refs
archon workflow artifacts <run-id> plan.md      # print the plan
archon workflow answer --ref <ref> --choose approve --text "Keep the flag handling in cli.ts"
```

To stop the run instead, answer `--choose reject --text "Too broad"`.

The answer is only recorded. A running `archon serve` or `archon workflow wake` continues the run. Without one, continue it yourself with `archon workflow resume --run <run-id>`. Then follow it with `archon workflow logs <run-id> --follow --format text`, and look at the result with `archon workflow get <run-id>`.

## Where to go next

- Every field and node kind: [workflow language](/reference/workflow-language/).
- To build a change and have it reviewed, read in this order: [loops](/guides/loop-nodes/), to try until the tests pass; [results](/guides/results/), for verdicts a program can read; [sessions](/guides/sessions/), to give findings back to the agent that built it; [workflow packs](/guides/workflow-packs/), to use it in several projects.
- Carry one issue from start to finish: [items and stages](/guides/items-and-stages/).
