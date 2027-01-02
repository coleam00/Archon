---
title: Test a workflow
description: Read this when you changed a workflow and want proof that it works before a run spends anything.
category: guides
area: workflows
audience: [user, operator]
sidebar:
  order: 19
---

Three checks run without a model call and without creating a run. Do them in this order after each edit. `build-change` stands for your own workflow; here it is the one from [your first workflow](/getting-started/first-workflow/):

```bash
archon validate workflows build-change
archon workflow dry-run build-change --stubs stubs.yaml
archon workflow test build-change
```

They prove the wiring: which nodes run, what text they get, how the run ends. They do not prove what a model will write.

## Validate

`archon validate workflows <name>` checks the file, the references between nodes, the commands, scripts and MCP files it names, the providers, the pack's settings and its rules. Read the warnings too: an unknown key only warns, and the workflow then runs without it. For a stage that a rule of its pack starts, it also warns about each outcome that would leave the item stopped, unless [`returns.stops`](/guides/items-and-stages/#a-stage-ends-with-an-outcome) lists it.

An agent in Archon's chat, or [connected over MCP](/guides/mcp-connector/), runs the same check with the `workflowValidate` operation. On the command line that is `archon validate workflows <name> --project <project>`, from any directory. It reads the project's registered checkout, or the worktree that `--checkout` names.

With `--json`, `checked` says which files the check read: the commit, and the definition files that are not committed. Workflows from your Archon home are not part of that commit. A start reads the project's base branch, so a workflow that is committed only on another branch can pass here and still be missing in a start.

It does not prove that a rule will start the workflow. For that, see [triggers](/guides/triggers/).

## Dry-run

A dry run walks the graph with outputs that you write, called stubs. Let Archon make the first file, then edit it to describe one route:

```bash
archon workflow dry-run build-change --stubs-init stubs.yaml
archon workflow dry-run build-change --stubs stubs.yaml --message "Add a --version flag"
```

**A dry run does not see commits that are only on your local branch.** Like a start, it reads the project's base branch with this folder's uncommitted files on top. After you commit on a feature branch it traces the old version, or does not find the workflow. So dry-run before you commit. `validate` and `test` read the folder as it is. If it cannot find the base branch, set `worktree.baseBranch` in `.archon/config.yaml`.

A stub file maps node ids to outputs: a text, or JSON that fits the node's `output_format`.

```yaml
plan: { summary: Add the flag. }
approve-plan: { decision: approve, text: "" }
implement: Added the flag.
test: { passed: true, output: 12 pass }
```

The trace shows for each node whether it ran, why it was skipped, its text, and the provider and model it would use. A prompt's text has every value filled in. In a `bash` node, Archon's variables and `$INPUTS.<name>` show as reads of the environment, such as `${BASE_BRANCH+"$BASE_BRANCH"}`, not as their values. `$ARGUMENTS` stays as written in `bash` and `script`. It ends with two results. `Simulation outcome` says whether the walk completed, failed, paused or was cancelled. `Authored outcome` says what the workflow decided, if it declares an [outcome](/guides/results/#give-the-workflow-a-result).

- A node that is reached without a stub fails the dry run. `--default-stubs` fills in placeholders for agent, `bash` and `script` nodes.
- A `workflow:` node always needs a stub that you write: the scaffold leaves it out. With `fan_out`, give a list with one result per item.
- A `wait:` node without a stub ends the walk as paused. The stub of a question is its answer. The stub of a [wait on a time or an event](/guides/waits/) is the result it ends with, such as `{ status: satisfied, waited_ms: 3600000 }`. `waited_ms` is at least the wait's duration, or its deadline when the event expired.
- A node from an included workflow is `<include>__<node>`. A node in a loop body keeps its own id.
- An `include:` with `fan_out` cannot be dry-run, also not with a stub. Test the included workflow by itself.

`--exec-code` runs the `bash` and `script` nodes that have no stub, and the `until_bash` checks of loops. They run on your machine, in this checkout, with your environment. Use it only for code you trust. Three things stay inside the dry run: [state documents](#test-steps-that-keep-state), and notices and [trigger fires](#test-steps-that-fire-a-rule), which it lists instead of sending. Other `archon` commands that can change your install [are refused](#test-steps-that-call-other-archon-commands).

A step ends as it does in a run: the same output, skip or error, and the same end of a loop. So:

- **Without a `timeout` it runs until it ends.** A `bash` or `script` node or an `until_bash` check that hangs also hangs the dry run or the fixture. Give a node that can hang a `timeout`. With `on_timeout: skip`, a timed-out step is skipped as in a run.
- **It can read [`$NODE_OUTCOMES_FILE` and `$TYPED_ARTIFACTS_FILE`](/reference/variables/#report-what-other-nodes-did)**, which list what the dry run produced so far, stubs included. A generated placeholder is not listed. After a node that got one, both variables are empty: a body that names them fails, and `outcomes()` throws. The reason of the failed step names the nodes that need a stub.
- **`retry:` applies, without the wait.** The trace shows how often the step ran, such as `[2 attempts]`, and the last failure.
- **`mutates_checkout: false` is enforced.** A step that changes the checkout fails. That includes a new untracked file, which a run alone in its worktree moves aside; a dry run moves nothing. Nor does it make [copies](/guides/worktrees/#read-only-nodes-side-by-side), so a change also fails the read-only nodes that ran beside the writer.
- **[Artifact pointers](/guides/results/#return-a-large-file) are checked.** One that names a missing file fails the step.

With `--exec-code`, the trace shows `[REDACTED]` for each secret Archon knows, also under `--json`. The next step still gets the real value. In the reason of a failure, a secret shorter than 8 characters, or only a part of a secret, can still show.

## Keep tests as fixtures

A fixture is a stub file with the result you expect. Save it as `fixtures/<name>.stubs.yaml` beside the workflow, one per route:

```yaml
plan: { summary: Add the flag. }
approve-plan: { decision: approve, text: "" }
implement: Added the flag.
test: { passed: true, output: 12 pass }
fixture:
  expect: completed
  reached: [implement, test]
```

`archon workflow test` runs every fixture it finds. It ignores a file whose name does not end in `.stubs.yaml`, and names it in the output. Give it a workflow, a pack or a folder to run fewer. It exits 1 when one fails, so it fits in CI.

A node that is reached without a stub fails the fixture. That is how you prove that a node stays skipped: leave out its stub.

The `fixture:` block takes these keys:

| Key | What it checks or sets |
|---|---|
| `expect` | How the walk ends: `completed` (default), `failed`, `paused` or `cancelled` |
| `fail-node` | Needed with `expect: failed`: the node that must fail, or the exact list. A failure in a loop body is two: the node and its loop |
| `authored` | The outcome the workflow must decide |
| `reached` | Nodes that must complete. A node that is meant to fail goes in `fail-node`, not here |
| `resolved-text-contains` | A text that must reach a node: `{ fix: "expected 1.2.0" }`. A `workflow:` node has no text to check. To check a [value that a `bash` node reads from the environment](#dry-run), run the node with `exec-code: true` and check its `outputs` |
| `outputs` | What a `bash` or `script` node that ran must return, or part of it; [see below](#check-what-a-script-returned) |
| `returns` | What the workflow must return, or part of it; [see below](#check-what-a-script-returned) |
| `inputs` | Values for the workflow's inputs |
| `iteration-stubs` | One output per loop round; see below |
| `wait-labels` | The exact labels of a wait, under its node's name: `{ base: { topic: base-branch } }` |
| `session-continues` | Which node's session a `context: { resume }` node continues |
| `state` | The state documents that code finds, by name. Needs `exec-code: true` |

Beside the block, `exec-code: true` runs code as [`--exec-code`](#dry-run) does, but in a scratch worktree of your last commit. Uncommitted files are not in it. It is not a sandbox: the code can still reach your machine and the network. Its calls to `archon` [cannot change your install](#test-steps-that-call-other-archon-commands).

### Check what a script returned

`authored` checks the outcome, not the values beside it. Take a workflow that accepts an answer only with its proof. Its script `check` must end `withheld` and return no answer when the quote is invented. A script that ends `withheld` and still hands the answer on would pass with `authored` alone. Name the field it must leave empty:

```yaml
ask: { answer: Refused answer, quote: Invented quote }
fixture:
  authored: withheld
  outputs:
    check: { answer: "" }
  returns: { answer: "" }
exec-code: true
```

`outputs` takes node ids. `returns` checks the workflow's own result, from the node its [`returns:`](/guides/results/#give-the-workflow-a-result) names. Here both read the same node, so one is enough. When the script hands the answer on, the fixture fails and says where:

```text
node 'check' output.answer: expected "", got "Refused answer"
```

- A mapping checks only the keys you write, at any depth. Everything else must be equal: a text, a number, `null`, a whole list. `{}` matches only an empty mapping.
- A node without `output_format` returns text, also when the text is JSON.
- In a loop, the last round counts.
- Values that Archon knows as secrets are masked in the message.

Only what code computed in this test is checked, so the node must be a `bash` or `script` node without a stub, under `exec-code: true`. The fixture fails with the reason when the node was stubbed, skipped, failed or not reached. For a `loop`, check the node inside it. `returns` also fails when the workflow declares no `returns:` or the walk does not complete. `authored` is different: it accepts the outcome from a stub.

### Loops

Without `exec-code: true`, Archon does not run `until_bash` and takes a loop as done after round one. To test several rounds, run the check and give one output per round:

```yaml
fixture:
  expect: completed
  reached: [review, after]
  iteration-stubs:
    review:
      - { ready: false, notes: Handle the empty case. }
      - { ready: true, notes: Fine. }
exec-code: true
after: done
```

The last entry repeats when there are more rounds.

When the rounds run out, `archon workflow dry-run --exec-code` shows how the last `until_bash` check ended: its exit code and the end of what it printed, with secrets masked. That tells a check that said "not yet" from one that cannot run. `archon workflow test` shows only the exit code, also for a fixture that passes through `on_exhausted: complete`.

### Test steps that keep state

Code that a dry run or a fixture executes gets [state documents](/reference/state/) of its own. They start empty, never with what your project has stored. Later steps see what earlier ones wrote, with the same revisions, conflicts and leases as in a run, and all of it is gone when the test ends.

```yaml
name: count-visits
description: Count one visit and report the total
nodes:
  - id: count
    runtime: bun
    script: |
      import { emit, state } from 'archon:script';
      const { revision } = state.update('visits', (total: number | null) => (total ?? 0) + 1);
      emit({ revision });
  - id: report
    depends_on: [count]
    runtime: bun
    script: |
      import { state } from 'archon:script';
      console.log(`${state.get('visits').value} visits`);
```

`archon workflow dry-run count-visits --exec-code` starts without the document and reports `1 visits`. A fixture can say what is there at the start. Each document then begins at revision 1:

```yaml
fixture:
  state:
    visits: 41
  outputs: { report: 42 visits }
exec-code: true
```

### Test steps that fire a rule

`trigger.fire` and `archon trigger fire` start nothing in code that a dry run or a fixture executes. `archon workflow dry-run` lists each fire after the trace, and `--json` has them under `fires`:

```text
Fire (not sent) from decide: rule "review-kit/review-by-hand", inputs {"change":"42"}, item not given, delivery id "review-42"
  not checked: whether the rule is registered in that project, and what its file says; ...
```

`trigger.fire` returns `disposition: null`, `run: null` and a `receiptId` that names no receipt. So a script that reads the started run's id from `disposition` takes its path for no id.

- **Checked, and refused as in a run:** the options, the `--inputs` file, the form of a `--binding` file, the run config, and the form of each `--model`.
- **Not checked, and listed as such:** whether a named rule is registered, the rule's user, whether the project directory and the workflow exist, whether the workflow takes the inputs, which item the start is on when the fire does not settle it, whether the delivery id was used before, and whether the start could be prepared and would be admitted. Use [`archon trigger check`](/guides/triggers/) for registered rules.

`archon workflow test` does not print the fires. Let the script return what it decided, and check that with [`outputs`](#check-what-a-script-returned).

### Test steps that call other Archon commands

In code that a dry run or a fixture executes, `archon` cannot change your install:

- **Commands that only read work.** They read your real install: `archon workflow get`, `archon item list`, `archon hold list`.
- **Commands that can change the install are refused.** `archon hold set`, `archon item title-set`, `archon project add`, `archon trigger add` or a command that starts a run changes nothing, exits 2 and says that it does not work in a dry run. With `--json`, `refusal.code` is `dry_run`. To test the steps after it, stub the node that calls it.
- **`archon forge` still reaches the forge.** A comment or a merge it makes is real.

This holds for the `archon` command. A request that the code sends to a running Archon server still changes the install.

## Prove that a test can fail

A fixture that never failed proves little. Break the workflow once, for example by turning a condition around, and see the fixture fail. Then put it back.

## Try it for real

`archon workflow try --workflow <name> --project <project> --source .` starts a real run with the workflow files of this directory, committed or not. This one calls models and costs money.

To test a fan-out for free, copy the workflow, replace each agent with a `bash:` node that prints an answer, and start the copy with `workflow try`. It writes real state, so use a project made for testing.

To keep a try out of your install's lists and attention, for example a stage that asks questions, give it a home of its own: set `ARCHON_HOME` to a new folder, register the project there with `archon project add`, and install the agent plugins it needs. Logins stored in your usual home do not come along: without one of its own, an agent uses the login of its own CLI. Its runs, items and questions are then only in that home. `archon forge` still writes to the real forge.
