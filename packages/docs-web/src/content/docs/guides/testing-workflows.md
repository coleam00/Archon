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

`archon validate workflows <name>` checks the file, the references between nodes, the commands, scripts and MCP files it names, the providers, the pack's settings and its rules. Read the warnings too: an unknown key only warns, and the workflow then runs without it. Validation also warns about each outcome that would leave an [item](/guides/items-and-stages/) stopped. That is no problem for a workflow you only start by hand.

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

The trace shows for each node whether it ran, why it was skipped, its text with everything filled in, and the provider and model it would use. It ends with two results. `Simulation outcome` says whether the walk completed, failed, paused or was cancelled. `Authored outcome` says what the workflow decided, if it declares an [outcome](/guides/results/#give-the-workflow-a-result).

- A node that is reached without a stub fails the dry run. `--default-stubs` fills in placeholders for agent, `bash` and `script` nodes.
- A `workflow:` node always needs a stub that you write: the scaffold leaves it out. With `fan_out`, give a list with one result per item.
- A `wait:` node without a stub ends the walk as paused. The stub of a question is its answer. The stub of a wait on a time or an event is the result it ends with, such as `{ status: satisfied, waited_ms: 3600000 }`; nothing is waited for. [`workflow dry-run`](/reference/cli/#workflow-dry-run-name) shows each form.
- A node from an included workflow is `<include>__<node>`. A node in a loop body keeps its own id.
- An `include:` with `fan_out` cannot be dry-run, also not with a stub. Test the included workflow by itself.

`--exec-code` runs the `bash` and `script` nodes that have no stub, and the `until_bash` checks of loops. They run on your machine, in this checkout, with your environment. Use it only for code you trust. Two things stay inside the dry run: [state documents](#test-steps-that-keep-state), and notices, which it lists instead of sending.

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

`archon workflow test` runs every fixture it finds. It ignores a file whose name does not end in `.stubs.yaml`, without a word. Give it a workflow, a pack or a folder to run fewer. It exits 1 when one fails, so it fits in CI.

A node that is reached without a stub fails the fixture. That is how you prove that a node stays skipped: leave out its stub.

The `fixture:` block takes these keys:

| Key | What it checks or sets |
|---|---|
| `expect` | How the walk ends: `completed` (default), `failed`, `paused` or `cancelled` |
| `fail-node` | Needed with `expect: failed`: the node that must fail, or the exact list. A failure in a loop body is two: the node and its group |
| `authored` | The outcome the workflow must decide |
| `reached` | Nodes that must complete. A node that is meant to fail goes in `fail-node`, not here |
| `resolved-text-contains` | A text that must reach a node: `{ fix: "expected 1.2.0" }`. A `workflow:` node has no text to check |
| `inputs` | Values for the workflow's inputs |
| `iteration-stubs` | One output per loop round; see below |
| `wait-labels` | The exact labels of a wait, under its node's name: `{ base: { topic: base-branch } }` |
| `session-continues` | Which node's session a `context: { resume }` node continues |
| `state` | The state documents that code finds, by name. Needs `exec-code: true` |

Beside the block, `exec-code: true` runs code as `--exec-code` does, but in a scratch worktree of your last commit. Uncommitted files are not in it. It is not a sandbox: the code can still reach your machine and the network.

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

### Test steps that keep state

Code that a dry run or a fixture executes gets [state documents](/reference/state/) of its own. They start empty, never with what your project has stored. Later steps see what earlier ones wrote, with the same revisions, conflicts and leases as in a run, and all of it is gone when the test ends.

```yaml
name: count-visits
description: Count one visit and report the total
nodes:
  - id: count
    runtime: bun
    script: |
      import { emit, refuse, state } from 'archon:script';
      const before = state.get('visits');
      const total = Number(before.value ?? 0) + 1;
      const write = state.put('visits', total, { ifRevision: before.revision });
      if (write.ok) emit({ total });
      else refuse(`not saved: ${write.conflict}`);
  - id: report
    depends_on: [count]
    bash: archon state get visits
  - id: tell
    depends_on: [report]
    prompt: "Say how many visits there were: $report.output"
```

`archon workflow dry-run count-visits --exec-code --default-stubs` runs both steps and starts without the document. A fixture can say what is there at the start. Each document then begins at revision 1:

```yaml
fixture:
  state:
    visits: 41
  resolved-text-contains: { tell: '"value": 42' }
exec-code: true
tell: done
```

## Prove that a test can fail

A fixture that never failed proves little. Break the workflow once, for example by turning a condition around, and see the fixture fail. Then put it back.

## Try it for real

`archon workflow try --workflow <name> --project <project> --source .` starts a real run with the workflow files of this directory, committed or not. This one calls models and costs money.

To test a fan-out for free, copy the workflow, replace each agent with a `bash:` node that prints an answer, and start the copy with `workflow try`. It writes real state, so use a project made for testing.
