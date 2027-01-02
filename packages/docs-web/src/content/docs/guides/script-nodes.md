---
title: Run code in a workflow
description: Read this when code should do a step of a workflow, or a script must read inputs, call the forge or use Archon from inside a run.
category: guides
area: workflows
audience: [user]
status: current
sidebar:
  order: 13
---

A `script:` node runs TypeScript, JavaScript or Python with no AI. Use one for work with a right answer: reading data, checking a rule, calling an API. What it prints on stdout is its output, and a non-zero exit or an uncaught error fails the node. For a few shell commands, use a `bash:` node.

## A script with an input and a result

```yaml
name: classify-report
description: Rate a bug report
inputs:
  report:
    description: The text of the report
    required: true
nodes:
  - id: classify
    script: classify
    runtime: bun
    with:
      report: $INPUTS.report
    output_format:
      type: object
      properties:
        severity: { type: string, enum: [low, high] }
      required: [severity]

  - id: page
    depends_on: [classify]
    when: "$classify.output.severity == 'high'"
    bash: echo "This one is urgent."
```

```ts
// .archon/scripts/classify.ts
import { emit, input } from 'archon:script';

const report = input('report');
emit({ severity: report.includes('crash') ? 'high' : 'low' });
```

With `output_format`, stdout must be exactly one JSON document that matches the schema. Anything else fails the node, and Archon does not repair it or ask again. Without it, stdout is plain text. Print diagnostics to stderr, which is kept in the run's log and never fails the node.

The script starts in the run's checkout.

## Where the script lives

`script:` holds a name or the code itself. A value with a line break, a space or a shell character is code; a bare word is a file name without its extension.

| The workflow is | A named script comes from |
|---|---|
| In a pack | The workflow's `scripts/`, then the pack's `.shared/scripts/`, and nowhere else |
| A single file | `.archon/scripts/`, then `~/.archon/scripts/` |

`runtime` is required: `bun` for `.ts` and `.js`, `uv` for `.py`. A named script with the wrong extension fails to load.

Python code inline, with a package:

```yaml
nodes:
  - id: average
    runtime: uv
    deps: ["numpy>=2"]
    script: |
      import json
      import numpy
      print(json.dumps({"mean": float(numpy.mean([1, 2, 3]))}))
```

**Packages.** `deps` is for `uv` only, and each run gets a fresh environment: the project's own `pyproject.toml` and `.venv` do not apply. For Bun, an installed Archon runs the script on its own Bun and cannot install packages, so the project must have them in `node_modules`. A pack cannot count on that: keep its scripts free of npm packages.

`uv` must be on the `PATH`. `bun` only has to be there when you run Archon from source, or when your script starts another Bun process: in an installed Archon, `process.execPath` is Archon itself.

**Shared code.** Scripts of one pack import modules from its `.shared/` folder by relative path, such as `import { gate } from '../../.shared/gate.ts'`. A Python script adds the folder to `sys.path` first.

## Read values

- **A script gets no command-line arguments.** `process.argv` and `sys.argv` hold nothing from Archon. There is nothing on stdin either.
- Bind values with `with:` and read them with `input('<name>')`. A workflow input can be read the same way without a binding.
- Write the name in `input()` as a literal string. Archon then checks at load that something provides it.
- The run's message is in the variable `ARGUMENTS`.
- In Python, `input('pr-number')` is `os.environ['INPUTS_PR_NUMBER']`. A value over 128 KiB is left out of the environment. For one that can grow that large, read the file that `ARCHON_ENV_FILES` names:

```python
import json, os
plan = open(json.loads(os.environ["ARCHON_ENV_FILES"])["INPUTS_PLAN"]).read()
```

Inline code can also contain `$other.output`, which is pasted in as raw text before the code runs. That breaks on quotes and backticks in the text, and it lets another node's output become code. Prefer `with:`.

[Pass data between nodes](/reference/variables/) has the full list of variables, and what a skipped producer gives you.

## Use Archon from a script

Every Bun script, inline or named, can import `archon:script`. There is nothing to install.

| Export | Use it to |
|---|---|
| `input(name)` | Read an input as text. Empty when nothing gave it a value |
| `emit(value)` | Write the node's result as JSON. Call it once |
| `refuse(reason)` | Fail the node with a reason. **Return after it**: the script goes on |
| `runId()`, `artifactsDir()`, `packDir()` | Find the run's id, its artifact folder and the pack's folder |
| `outcomes()` | Read how each node of this run has ended so far |
| `forge(operation, request)` | Call GitHub, or another forge, through its plugin |
| `repository()` | Get the repository this run acts on, as `{ host, path }`, or `null` |
| `state.update`, `get`, `put`, `patch`, `delete`, `list`, `listValues`, `claim` | Keep data between runs. See [State](/reference/state/). In a dry run it is [state of the test](/guides/testing-workflows/#test-steps-that-keep-state) |
| `item()` | Read this run's item: its runs, questions, answers and links. `null` without one |
| `items(query)` | Read the project's items over a period, a page at a time |
| `runResult(id)` | Read the result of another run of this project |
| `linkItem`, `recordChange`, `recordMerge`, `recordLanding`, `recordTitle` | Record facts on this run's own item |
| `trigger.fire({ rule }, inputs, options)` | Start work through a rule of this pack, [by its name](/guides/triggers/#fire-a-rule-of-your-own-pack-by-name). A rule file you wrote yourself goes by its path. In a dry run it is [listed, not sent](/guides/testing-workflows/#test-steps-that-fire-a-rule). It [throws](/guides/triggers/#fire-a-delivery-again) when the start was refused or its run is dead |
| `notice(text, labels)` | Tell whoever watches attention what the run did. One line of at most 300 characters, 50 per run |

`archon script types --out archon-script.d.ts` writes every export with its types, and the request and result of each forge operation. Put the file in the `tsconfig.json` that covers your scripts. Write it again after you update Archon; `--check` tells you when it is stale.

Rules that prevent wrong results:

- **Never call `process.exit()`.** It can cut off a large result, which then reads as a complete one. Let the script end.
- **Never repeat a write whose outcome is unknown**; see [below](#act-outside-archon-once). `forge()` throws a `ForgeError`; when `error.mutation?.outcome` is `outcome_unknown`, the write may have happened. A `HostCommandError` after a write means the same when the host gave no answer or its store failed. When the host refused the write, such as a state value that is too large, nothing was written.
- `forge()` can block for up to 65 minutes, because it waits for a rate limit to end and tries once more. A shorter `timeout` on the node ends that wait.
- To change a [state document](/reference/state/#change-a-state-document), call `state.update`: it starts over when another run wrote first. The other `state` writes do not throw on a conflict. They return `{ ok: false, conflict }`, so check `ok`.
- In a [container run](/guides/container-isolation/), everything that talks to Archon throws: `forge`, `repository`, `state`, `item`, `items`, `runResult`, `notice`, `trigger.fire` and the record functions.

A script in another language, or a `bash:` node, calls `archon`: on the node's `PATH` it is the Archon that runs the node. Do not run `ARCHON_CLI_COMMAND` as a command. It is a JSON list of arguments, for programs that start a process without a shell.

A forge call that refuses cleanly:

```ts
import { emit, forge, input, refuse, repository } from 'archon:script';

const repo = repository();
const number = Number(input('pull-request'));
if (repo === null || !Number.isInteger(number)) {
  refuse('This needs a project on a forge and a pull request number.');
} else {
  const view = forge('pr.view', { selector: { kind: 'number', ref: { repo, number } } });
  emit({ draft: view?.pr.is_draft ?? null });
}
```

## Act outside Archon once

A script can die after it sent a mail and before it said so, and a resume runs it again. So record that you begin, act, then record how it ended:

```yaml
name: send-report
description: Send a report once, whatever happens in between
inputs:
  week: { required: true }
  text: { required: true }
  url: { required: true }
nodes:
  - id: send
    runtime: bun
    with: { week: $INPUTS.week, text: $INPUTS.text, url: $INPUTS.url }
    script: |
      import { emit, input, refuse, state } from 'archon:script';
      const doc = `reports/${input('week')}`;
      const before = state.get(doc);
      if (before.value === 'sent') emit({ sent: true });
      else if (before.value === 'sending') refuse(`Look whether ${doc} arrived, then set or delete it.`);
      else {
        const claim = state.put(doc, 'sending', { ifRevision: before.revision });
        if (!claim.ok) refuse('Another run is sending this report.');
        else {
          const reply = await fetch(input('url'), { method: 'POST', body: input('text') }).catch(() => null);
          if (reply?.ok) {
            state.put(doc, 'sent', { ifRevision: claim.revision.revision });
            emit({ sent: true });
          } else if (reply && [400, 401, 403, 404, 422].includes(reply.status)) {
            state.put(doc, 'refused', { ifRevision: claim.revision.revision });
            refuse(`Not sent: ${reply.status}`);
          } else refuse(`It may have been sent: ${reply?.status ?? 'no answer'}`);
        }
      }
```

- Only a clear refusal, such as those five codes, says that nothing happened. **After a timeout, a lost connection or any 5xx, 502 and 504 included, the outcome is unknown.** An operator looks at the other side, then runs `archon state put` or `archon state delete`.
- If the API takes an idempotency key, send one: a repeat of the same request is then safe. **Many APIs ignore new content under an old key** and still answer that all is well. Find out what became of the first try before you send a changed text.

## Files and environment

- Write files to `$ARTIFACTS_DIR` (kept with the run) or `$NODE_SCRATCH_DIR` (thrown away). **Never write beside the script**: a run uses a read-only copy of its workflow files, and the write fails.
- The script gets Archon's environment and the project's own variables. It does **not** get the `.env` file of the repository it works in. Load that file yourself if you need it.
- A `.env` beside a workflow or script is never copied into the run.

## Time limits and leftovers

A script has no time limit unless you set one.

```yaml
nodes:
  - id: scan
    script: scan
    runtime: bun
    timeout: 600000        # milliseconds
    on_timeout: skip       # skipped instead of failed; use it only for an optional result
```

A timeout or a cancelled run ends the node's whole process tree. Two things can survive: a process that moved itself to another group, for example with `setsid`, and a command inside a container.

A background process that a finished node left behind is ended when the run ends. If Archon cannot confirm that it is gone, the run keeps its slot and its checkout. Stop the process, then free them with `archon hold withdraw --run <run-id>`.

A failed script is not retried unless the node has a `retry:`. A non-zero exit is retried only with `on_error: all`. See [Failure and resume](/guides/failure-and-resume/).

## Try a script

`archon validate workflows <name>` checks that the file exists, that its runtime is there and that every input it reads is provided.

To run the code without the workflow's AI nodes, use a dry run with stubs; [Test a workflow](/guides/testing-workflows/) shows how. To run or test a script by hand, let Archon write the file that provides `archon:script`:

```bash
archon script preload --out test/archon-script.preload.ts
INPUTS_REPORT="crash on start" bun --preload ./test/archon-script.preload.ts .archon/scripts/classify.ts
```

`bun test` takes the same `--preload`. Outside a run nothing sets the inputs or the connection to Archon, so set what the script reads yourself.
