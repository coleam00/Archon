---
title: Passing data
description: Read this when a node needs something from the run or from another node, or a value arrives empty, quoted or not at all.
category: reference
area: workflows
audience: [user, operator]
sidebar:
  order: 2
---

A node gets data from the run through variables such as `$ARGUMENTS`, and from other nodes through references such as `$plan.output`. Archon replaces both in prompts, command files, `bash:` and inline `script:` bodies before the node starts.

## Variables

| Variable | What it is |
|---|---|
| `$ARGUMENTS`, `$USER_MESSAGE` | The message the run was started with. Empty when there was none; to [require one](/reference/workflow-language/#require-a-message), declare an input `from: message` |
| `$INPUTS.<name>` | A declared input of the workflow, or a value bound with `with:`. A name that the workflow's `inputs:` does not declare is refused when it loads, and an input without a value fails the node. [In `bash:`](#in-bash) it reads the environment; [in `script:`](#in-script) it is refused |
| `$<id>.output` | All of node `<id>`'s output, as text |
| `$<id>.output.<a>.<b>` | One field of an output that is a JSON object. Fields of objects only, no array index |
| `$ARTIFACTS_DIR` | This run's own directory for files, outside the repository. It stays until the run's files are cleaned up |
| `$NODE_SCRATCH_DIR` | A directory for this node only, removed when the node ends |
| `$STATE_DIR` | The project's directory for files that outlive a run; see [state](/reference/state/) |
| `$PACK_DIR` | The folder of the pack this workflow file is in, as the run copied it. Read only. An error outside a pack |
| `$BASE_BRANCH` | The branch the work goes back to. In a run in the project's own checkout, the files on disk need not be from it |
| `$RUN_START_COMMIT` | The commit the run started from; see [below](#run_start_commit) |
| `$DOCS_DIR` | `docs.path` from the config, or `docs/` |
| `$WORKFLOW_ID` | The run's id |
| `$ADOPTED_RUN_DIR` | The files of the run this one continues with `--adopt`. An error otherwise |
| `$LOOP_PREV.<id>.output` | Inside a `loop:`, what the loop's node `<id>` returned last round. Empty in round one, and when that round skipped the node |
| `$TYPED_ARTIFACTS_FILE` | A JSON file that lists every output with an `output_type` |
| `$NODE_OUTCOMES_FILE` | A JSON file that lists what each node did; see [below](#report-what-other-nodes-did) |

Three things to know:

- A text is replaced once. When a message or an output itself contains `$plan.output`, it stays as written.
- The question of a [wait](/guides/waits/) and its labels fill only `$WORKFLOW_ID`, `$ARTIFACTS_DIR` and `$STATE_DIR` of the run's variables, beside node outputs, `$LOOP_PREV` and `$INPUTS`. Every run has these three and a resume keeps them, so the question does not change while it waits. `archon validate workflows` warns about each other one.
- There is no `$1` to `$9`. Declare inputs instead.

### `$BASE_BRANCH` fail fast

A node that uses `$BASE_BRANCH` fails when the run has no base branch: in a folder project, or when Git detection finds none. Start a new run with `--base <branch>`, or set `worktree.baseBranch` in `.archon/config.yaml`. A resumed run keeps the base it started with.

### `$RUN_START_COMMIT`

The commit the run's checkout stood at before the first node. It is the value `archon workflow get <run-id> --json` shows as `checkout.baseline.commit`, and it stays the same when nodes commit and when the run is resumed. A sub-run has its own. Use it to see what changed since then. `git diff` leaves out new files that were never added to Git, so list those too:

```bash
git diff "$RUN_START_COMMIT"               # committed or not, in files Git tracks
git ls-files --others --exclude-standard   # new files not added to Git
```

- **Some runs have no such commit:** the checkout is not a Git repository or has no commit yet, it is a Git checkout in a container, or Archon could not read it. A prompt or body that names `$RUN_START_COMMIT` then fails the node, and the environment variable is empty. To handle that case yourself, read the environment: `${RUN_START_COMMIT}` in `bash:`, `process.env.RUN_START_COMMIT` in a script.
- **It marks where this run started, not where the branch left its base.** In a reused or adopted worktree, commits of earlier runs come before it. It also does not say whether the checkout had uncommitted changes then.
- **An agent gets it from its prompt or command file,** not from its shell's environment.

## Read another node's output

**Put the node you read in `depends_on`,** directly or through other nodes. Otherwise the workflow does not load, and the error names the dependency to add. A node inside a `loop` that reads one outside needs the dependency on the loop.

What you get depends on how it ended:

| The producer | `$id.output` | `$id.output.field` | `with:` |
|---|---|---|---|
| completed | the text | the value; an error when the field does not exist | the value with its type |
| was skipped | an empty text, silently | an error | an error. With `if_skipped`: that value |
| failed | an error | an error | an error, also with `if_skipped` |

"An error" fails the node that reads. A field that the producer's `output_format` declares but the output leaves out reads as empty. [Results](/guides/results/) covers fields.

To run after a failure and say what happened, do not read the failed node. Read [`$NODE_OUTCOMES_FILE`](#report-what-other-nodes-did).

## In a prompt or command file

Write the variable where the text should go:

```yaml
- id: fix
  depends_on: [classify]
  prompt: |
    Fix this $classify.output.type:
    $ARGUMENTS
```

A command file can use `$classify.output.type` the same way. Prefer `with:`, so that the file does not depend on another node's name.

For anything long, such as a plan, have one node write a file to `$ARTIFACTS_DIR` and tell the next where it is.

## In `bash:`

Node outputs need care with quotes. Everything else is an environment variable.

**Node outputs: assign, then quote.** Archon puts its own quotes around the value, so yours become part of the data.

```bash
verdict=$check.output.verdict       # right
[ "$verdict" = "ok" ] && echo pass

echo "$check.output.verdict"        # wrong: prints 'ok', with the quotes
```

`archon validate workflows` warns about the wrong form.

**Free text arrives as environment variables:** `$ARGUMENTS`, and in `until_bash` also `$LOOP_PREV_OUTPUT`, the output of the round before. Read them quoted, as `"$ARGUMENTS"`. Archon never puts these texts into the script itself, so a message cannot run as code.

**Inputs arrive the same way.** An input `base-branch` is `"$INPUTS_BASE_BRANCH"`: upper case, with `_` for `-`. You can also write `$INPUTS.base-branch`, with or without double quotes: Archon turns it into a read of that variable, and the node fails when the input has no value.

**So do Archon's own variables,** such as `$ARTIFACTS_DIR`, `$DOCS_DIR` and `$BASE_BRANCH`. You get the exact value with or without quotes, also for a path with spaces or backslashes.

Inside single quotes or a heredoc with a quoted delimiter, such as `<<'EOF'`, bash expands nothing. An input or one of Archon's variables is refused there, and the workflow does not load. Text that a shell runs later reads its own environment, so write braces: `trap 'rm -rf "${NODE_SCRATCH_DIR}"' EXIT`. `until_bash` follows the same rules.

## In `script:`

Bind the value with `with:` and read it by name:

```yaml
- id: report
  depends_on: [check]
  runtime: bun
  with:
    result: $check.output
    limit: 3
  script: |
    import { input } from 'archon:script';
    const result = JSON.parse(input('result'));
    if (result.failures > Number(input('limit'))) console.log('too many');
```

`input()` always returns text: a value that is not text arrives as JSON, so parse it. In Python, read `os.environ['INPUTS_LIMIT']`.

- `$INPUTS.x` in a script is refused, in a comment too: the workflow does not load. Read `input('x')`.
- `$ARGUMENTS` is not replaced in a script. Read `process.env.ARGUMENTS`.
- A `$node.output` inside an inline script is pasted raw, without quotes. Output with a quote in it breaks the code. Use `with:`.
- A script in a file is never rewritten, so there only `with:` and the environment work. `$INPUTS.x` is refused there too.

## Bind values with `with:`

`with:` works on `command`, `script`, `include` and `workflow` nodes. The receiver reads `$INPUTS.<name>` in text, and `INPUTS_<NAME>` or `input('<name>')` in code. A bound name wins over a workflow input of the same name.

| You write | The receiver gets |
|---|---|
| `count: 3`, `flags: [a, b]` | that value, with its type |
| `verdict: $check.output.verdict` | the value itself: a boolean stays a boolean, an object an object |
| `title: "Fix for $check.output.name"` | a text with the reference filled in |
| `fix: { from: $fix.output.summary, if_skipped: "" }` | the output, or the empty text when `fix` was skipped. Any JSON value works |
| `start: $build.execution.checkoutStart` | where the checkout stood when `build` started: the commit, and whether it was clean |

The `from` form is for joins after a branch that may not run. The plain form fails the node there. Only a text with other words around the reference, like `title` above, gets an empty text for a skipped node. Give the reader a `trigger_rule` that lets it start then, such as `all_done`:

```yaml
- id: summary
  depends_on: [check, fix]
  trigger_rule: all_done
  runtime: bun
  with:
    fix: { from: $fix.output.summary, if_skipped: "" }
  script: |
    import { input } from 'archon:script';
    console.log(input('fix') || 'Nothing to fix.');
```

On a `command` or `script` node every object value is read as this form. On `include` and `workflow` other objects are plain data. [Composition](/guides/composition/) has what an included workflow can do with a value.

## Collect every output of one type

`$id.output` names one node. To get all outputs of a kind, also from every round of a loop and from inside an included workflow, give the producers an `output_type` and bind by type:

```yaml
nodes:
  - id: rounds
    loop:
      max_iterations: 4
      until_bash: 'ready=$review.output.ready; [ "$ready" = true ]'
      nodes:
        - id: review
          prompt: Review the change.
          output_type: review
          output_format:
            type: object
            properties: { ready: { type: boolean } }
            required: [ready]
  - id: count
    depends_on: [rounds]
    runtime: bun
    with:
      reviews: { outputs: review }
    script: |
      import { input } from 'archon:script';
      console.log(JSON.parse(input('reviews')).filter(r => !r.value.ready).length);
```

The script gets a JSON list, oldest first, of `{ node, loop, at, value }`. Only `script` nodes can bind this way, and each producer needs an `output_format`. Every producer must come before the reader. An agent reads `$TYPED_ARTIFACTS_FILE` instead, which lists files, not values.

## Report what other nodes did

A last node with `trigger_rule: all_done` runs after a failure too. It reads `$NODE_OUTCOMES_FILE`:

```yaml
- id: report
  depends_on: [test, publish]
  trigger_rule: all_done
  runtime: bun
  script: |
    import { outcomes } from 'archon:script';
    for (const node of outcomes().nodes)
      if (node.state === 'failed') console.log(node.node_id, node.error);
```

Each entry has `node_id`, `state` (`pending`, `running`, `completed`, `failed` or `skipped`), and the error, the reason for a skip, or the JSON output. The node that reads the file is `running`, also when it failed before a resume. A node in a loop has one entry for each round. The run still ends as failed. A dry run has this file [for the code it executes](/guides/testing-workflows/#dry-run).

## Large values

- An environment variable holds at most 128 KiB. A larger input or binding is left out of the environment, on every platform, and a body that names the variable fails. `input()` still reads it. In bash or Python, read the file that `ARCHON_ENV_FILES` names:

  ```bash
  plan="$(cat "$(jq -r .INPUTS_PLAN <<<"$ARCHON_ENV_FILES")")"
  ```

- A `bash` or `script` node that prints more than 64 MiB fails.
- Return a path or an [artifact pointer](/guides/results/#return-a-large-file) instead of a large text.

## Files and scratch space

- `$ARTIFACTS_DIR` is for evidence and for files that later nodes read. `archon workflow artifacts <run-id>` lists them.
- `$ARTIFACTS_DIR/.archon/scratch/` is for large temporary things that several nodes share, such as a second checkout. Create it with `mkdir -p`. Archon deletes it when the run ends, so a resumed run starts without it.
- `$NODE_SCRATCH_DIR` is for what one node needs. Never pass its path on.

To get output into the repository, write or copy it into the checkout in a node of its own and commit it there.

## Secrets

**Never pass a secret as an input.** Archon stores inputs as plain text and shows them in prompts and logs, whatever their name. It also stores what a `bash` or `script` node prints.

Set the secret as a [project variable](/reference/security/#a-projects-secrets), or in `~/.archon/.env` under a name that ends in `TOKEN`, `KEY`, `SECRET` or `PASSWORD`. Archon removes such values from the logs it writes, but not from a node's output.
