---
title: Write a prompt for a workflow node
description: Read this when you write the prompt of a workflow node or a command file, or when an agent in a run does something other than what you meant.
category: guides
area: workflows
audience: [user]
status: current
sidebar:
  order: 12
---

A command is a Markdown file that holds the prompt of an agent node. A short prompt can stay in the YAML as `prompt:`. Move it to a command when it is long or when several nodes use it.

## The file

```markdown
---
description: Finds the cause of a reported bug
---

Find the cause of the bug in this report:

$INPUTS.report

Read the code before you trust the report. Cite the line that causes the bug.
If you cannot prove a cause, say what is missing and stop.

Write what you found to $ARTIFACTS_DIR/cause.md.
```

```yaml
nodes:
  - id: investigate
    command: find-cause      # find-cause.md, without the extension
```

- In a pack, the file is in the workflow's `commands/` folder or the pack's `.shared/commands/`. A workflow that is a single file uses `.archon/commands/`, then `~/.archon/commands/`.
- The text between the `---` lines describes the file to whoever picks it. The node's agent gets the rest.
- Archon replaces [variables](/reference/variables/) in the text before the agent reads it. There are no positional arguments such as `$1`.
- `with:` on the node passes values from other nodes, which the file reads as `$INPUTS.<name>`.
- An empty file or a reference to a node that does not exist fails when the workflow loads.

## What makes a prompt work

The agent is a full coding agent, but it knows only its prompt, your project's instructions and the checkout. It does not know Archon, the other nodes or what failed before.

1. **Say what done looks like.** "Fix the login redirect in this issue. Keep the documented behaviour" beats "look into the login problem".
2. **Do not hand over a guess as a fact.** If you want the cause investigated, ask for that and leave your theory out, or mark it as unproven.
3. **Give it everything it needs.** Name the input, the files and the constraint in this prompt, even when the previous node had them.
4. **Ask for proof.** Without "cite the line" or "drop anything you cannot show", a reviewer fills the page with things that might be wrong.
5. **Give one node one job, and say what is out of scope.** "Do not touch the lockfile" matters as much as the task.
6. **Say when to stop.** Name what the agent must not decide by itself, and what it returns instead.
7. **Ask for output that something reads.** Nobody reads the chat of an unattended node. Point it at a file in `$ARTIFACTS_DIR`, a commit or a declared field.
8. **Return decisions as fields, not magic words.** Declare `output_format` and test the field. See [Results](/guides/results/).
9. **Do not trust a finished node as a yes.** An agent that declined the task also ends successfully. Read its field, or check with a `bash:` node such as the test suite.
10. **Do not write "try to".** Put what must hold in code that can fail the run.

Before you use a prompt, ask whether a good engineer who has seen nothing but this text and the repository could act on it. The same test applies to the `--message` you start a run with.
