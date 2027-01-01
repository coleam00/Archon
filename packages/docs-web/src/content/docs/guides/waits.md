---
title: Pause a run for an answer, a time or an event
description: Read this when a run must stop and wait for an operator's answer, a time or something outside Archon, or when a paused run does not continue.
category: guides
area: workflows
audience: [user]
status: current
sidebar:
  order: 15
---

A `wait:` node pauses the run. A paused run holds no process and no agent session, survives a restart, and continues from that node.

**Every output from before the wait is as old as the wait.** Read again after it what others can change, such as open alerts or the state of a branch.

A run on an item can often do better than pause: end, and leave its question or wait on the item, so that the answer starts the next run. See [asks](/guides/asks/) and [waiting for an event](/guides/items-and-stages/#wait-for-something-outside).

## Ask an operator

```yaml
name: plan-then-build
description: Plan a change, ask an operator, then build it
nodes:
  - id: plan
    prompt: Write an implementation plan for $ARGUMENTS.

  - id: review
    depends_on: [plan]
    wait:
      form: approval
      attention: |
        Approve this plan before the build starts?

        $plan.output

  - id: stop
    depends_on: [review]
    when: "$review.output.decision == 'reject'"
    cancel: The plan was rejected.

  - id: build
    depends_on: [review]
    when: "$review.output.decision == 'approve'"
    prompt: |
      Build this plan: $plan.output
      Notes from the operator: $review.output.text
```

**`reject` is an answer like any other.** It does not end the run. The `stop` node does that here.

Write the question so that someone who has not followed the run can decide. It can hold node outputs, `$INPUTS`, and the run's `$WORKFLOW_ID`, `$ARTIFACTS_DIR` and `$STATE_DIR`, so you can give a command to copy, such as `archon workflow get $WORKFLOW_ID`. Other run variables such as `$BASE_BRANCH` stay as written, and `archon validate workflows` warns about them: print the value in an earlier node and use its output.

### Forms

| `form` | The answer | The next node reads |
|---|---|---|
| `message` (default) | Free text, which may be empty | `{ text }` |
| `approval` | `approve` or `reject`, and optional text | `{ decision, text }` |
| `select` | One of the declared options, and optional text | `{ decision, text }`, and `value` if the option has one |
| `multi_select` | One or more of the options, and optional text | `{ decisions, text }` |

### Options

```yaml
name: choose-base
description: Let an operator choose the branch a fix targets
nodes:
  - id: base
    wait:
      attention: Which branch should the fix target?
      form: select
      options:
        - id: use-main
          label: Base it on main
          does: The fix ships with the next release.
          value: { branch: main }
        - id: use-dev
          label: Base it on dev
          does: The fix waits for the release after that.
          value: { branch: dev }
      other: true
      recommendation:
        option: use-main
        why: The bug is in the released version.
      labels:
        topic: base-branch

  - id: apply
    depends_on: [base]
    runtime: bun
    with:
      choice: $base.output
    script: |
      import { emit, input } from 'archon:script';
      const { decision, text, value } = JSON.parse(input('choice'));
      emit(decision === 'other' ? { instruction: text } : value);
```

- An id is lower-case words joined by hyphens.
- `value` (on `select` only) is any JSON that the chosen option hands on. Read it whole, as above: `$base.output.value.branch` fails to load. It is visible in `--json` output and over the API, so put no secret in it.
- `other: true` (on `select` only) adds a choice with the id `other`, which needs text.
- `recommendation` is shown before the choices, on `select` and `approval`. An operator can take it with `--recommended`.
- `labels` are yours. Someone who watches attention can filter by them.
- `options` and `recommendation` can come from an earlier node: `options: $plan.output.options`. If what that node returned is not a valid list, the wait fails instead of asking. [A complete example](/guides/agree-or-ask/) builds them from who still objects.

The console, chat and command line refuse an answer the form does not allow.

### Name the files to read

When the question is about a file the run wrote, name the file instead of copying its text into the question:

```yaml
name: approve-plan
description: Write a plan to a file and ask an operator to approve it
nodes:
  - id: plan
    prompt: |
      Write an implementation plan for $ARGUMENTS
      to $ARTIFACTS_DIR/plan.md.

  - id: review
    depends_on: [plan]
    wait:
      form: approval
      attention: Approve this plan before the build starts?
      artifacts:
        - type: archon_artifact
          run_id: $WORKFLOW_ID
          path: plan.md
```

The console opens each file beside the answer buttons: Markdown as a document, anything else as plain text. The command line, chat and a tracked issue list each file with the command that prints it, such as `archon workflow artifacts <run-id> plan.md`. `--json`, the HTTP API and MCP return the list as `artifacts`.

- Every form takes `artifacts`. Only files of the run itself can be named, so `run_id` is always `$WORKFLOW_ID`.
- `path` is relative to `$ARTIFACTS_DIR` and can hold a reference, such as `reports/$plan.output.name`. The whole list can come from an earlier node: `artifacts: $plan.output.files`.
- If a file is missing, empty or not readable when the run pauses, the question is still asked and says so. Pointers that an earlier node returns are [checked when that node ends](/guides/results/#return-a-large-file), so a missing file there fails that node and the question is not asked.
- A path that leads out of the folder, also through a link, fails the node.
- An older Archon on the same database does not show the files, and drops them when it changes a label on the question.

To ask several independent questions at once, start one child run per question with `max_parallel: all`. See [Composition](/guides/composition/). To ask again after each revision, see [Loops](/guides/loop-nodes/#ask-between-rounds).

### Answer

```bash
archon workflow attention
archon workflow answer --ref <ref> --choose approve --text "Keep the old endpoint."
```

The first command lists each open question with its ref. A ref names one pause, so an answer meant for an earlier question of the same run is refused. The console, chat and the HTTP API take the same answers.

When a `workflow:` child asks, answer the child's own ref. The parent continues when the child has finished.

If the question has changed by the time the run continues, for example because an earlier node now returns something else, the old answer is dropped and the question is asked again, once. The answer after that is always taken. Naming other files changes the question; new text in a named file does not.

### When nobody answers in time

An `approval` or `select` question can have a deadline. When it passes, Archon answers `expired` and the run goes on along that route. A reminder, a second question and a fallback are ordinary steps after it:

```yaml
name: ask-about-rollback
description: Ask whether to roll back, remind once, and roll back when nobody answers
nodes:
  - id: first
    wait:
      attention: Checkout errors are rising. Roll back the release?
      form: approval
      deadline_ms: 3600000

  - id: remind
    depends_on: [first]
    when: "$first.output.decision == 'expired'"
    bash: echo "Nobody has answered about the rollback yet."

  - id: second
    depends_on: [remind]
    wait:
      attention: Roll back the release? Without an answer it rolls back in 30 minutes.
      form: approval
      deadline_ms: 1800000

  - id: roll-back
    depends_on: [first, second]
    trigger_rule: none_failed_min_one_success
    when: "$first.output.decision == 'approve' || $first.output.decision == 'expired' && $second.output.decision != 'reject'"
    bash: echo "Rolling back."
```

**Check that the first question expired before you read the second.** The second is asked only then, and a condition that reads a node that did not run fails the run.

- `deadline_ms` is a number, not a reference.
- A deadline passes only while a [waker](/guides/starts/#who-starts-the-work) runs, such as `archon serve`. Without one the question stays open, and attention shows `no_waker`. Resuming by hand does not end it.
- The first of an answer and the expiry counts. A late answer still counts until the expiry is recorded. A claim on the question does not stop the clock.
- Nobody can choose `expired`, and no option of such a question can have that id.
- An `expired` answer is not dropped when the question has changed.
- An older Archon on the same database drops the deadline when it changes a label on the question. Update every install first.

## Wait for a time

```yaml
name: check-after-deploy
description: Check the service an hour after a deploy
nodes:
  - id: settle
    wait:
      duration_ms: 3600000

  - id: check
    depends_on: [settle]
    bash: curl --fail --silent https://example.com/health
```

`until: "2027-03-01T08:00:00Z"` waits for a moment instead. It can also hold a reference to an earlier node's output. Resuming early does not shorten the wait: the run pauses again until the same time.

## Wait for an event

```yaml
name: wait-for-deploy
description: Continue when the deploy system reports back
nodes:
  - id: deploy
    wait:
      event: deploy.finished
      deadline_ms: 7200000

  - id: report
    depends_on: [deploy]
    when: "$deploy.output.status == 'satisfied'"
    bash: echo "Deployed."

  - id: late
    depends_on: [deploy]
    when: "$deploy.output.status == 'expired'"
    bash: echo "No word from the deploy after two hours." && exit 1
```

`event` is only a name; nothing listens for it. Whoever sees the event signals the run by the wait's ref, which is `waits.ref` in `archon workflow get <run-id> --json`:

```bash
archon workflow signal --ref <ref>
echo '{"ref":"<ref>","data":{"version":"1.4.2"}}' | archon workflow signal --data-file -
```

`deadline_ms` is required, and must be a number and not a reference. A wait on a time or an event returns `{ status, waited_ms }`, plus `event`, and `payload` with the data that was sent. `status` is `satisfied`, or `expired` when the deadline came first. An expired wait does not fail the run.

For GitHub events such as finished checks, use an [event source](/guides/event-sources/) and an item instead.

## What continues the run

Answering or signalling only records the fact. Something must then continue the run:

- `archon serve` does, unless it was started with `--no-wake`.
- Without a server, `archon workflow wake schedule install` installs a job that does. `archon workflow wake --watch` does it in a terminal, for as long as that is open.
- By hand: `archon workflow resume --run <run-id>`.

The process that continues a run uses its own environment, not the one the run started with. That can also be the one that sends a signal. So put what a run needs in the project's variables. To keep runs in your own shell, start the server with `--no-wake`, and signal and resume from that shell.

If the run's AI login no longer works when the wait is over, the run stays paused and `archon workflow attention` says why. Once the login works, the next wake continues it.

An `archon workflow signal` also tries to continue the run at once, and an `archon workflow run` that is still following the run continues it when a time is reached.

After an answer, the console and the command line say when something else must continue the run, with the command.

If an answered run stays paused, nothing is waking. `archon workflow attention` says so. When machines share a database, only [the machine that started the run](/guides/stop-and-resume/#the-run-was-started-on-another-machine) continues it.

## Keep others out while an operator decides

A run that waits gives back its slot on a [resource](/guides/starts/#limit-how-many-run-at-once), so another run can start in between. A parent that waits for a `workflow:` child keeps its slot. So let the parent hold the slot and the child ask:

```yaml
name: release
description: Release everything; a second release waits until this one has ended
resource: release
nodes:
  - id: steps
    workflow: release-steps
```

```yaml
name: release-steps
description: The steps of a release, with a question before the tag
resource: tagging
nodes:
  - id: check
    bash: ./scripts/check-release
  - id: ask
    depends_on: [check]
    wait: { form: approval, attention: "Tag this release?" }
  - id: tag
    depends_on: [ask]
    when: "$ask.output.decision == 'approve'"
    bash: ./scripts/tag-release
```

```yaml
name: hotfix
description: Release one fix, also while a release waits for an answer
resource: tagging
nodes:
  - id: tag
    bash: ./scripts/tag-release
```

While the question is open, a second `release` queues and a `hotfix` goes through. The two never tag at the same time.

## Where a wait is not allowed

- In a [container run](/guides/container-isolation/). The run is refused before it starts.
- In the middle of a `loop_group`. It must be the one last node.
- In a block that `include:` runs once per item with `fan_out`. Use a `workflow:` child per item.

A wait takes no `output_format`, `retry` or `always_run`.

## Test it

A dry run stops at a question unless the stubs answer it. A stub for the wait has the shape of its output:

```yaml
review: { decision: approve, text: "" }
```

For a question with a deadline, `{ decision: expired, text: "" }` takes the route of no answer.
