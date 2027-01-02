---
title: Sessions
description: Read this when an agent node should remember an earlier conversation, or must not.
category: guides
area: workflows
audience: [user, operator]
sidebar:
  order: 16
---

A session is the conversation an agent has with its provider: what it read, said and did. By default an agent node continues the session of the agent node before it. `context:` on the node changes that.

```yaml
name: build-and-review
description: Build a change, review it with fresh eyes, then let the builder fix it
nodes:
  - id: build
    prompt: Implement this change and commit it. $ARGUMENTS
  - id: review
    depends_on: [build]
    context: fresh
    prompt: Review the last commits on this branch. List what is wrong.
  - id: fix
    depends_on: [review]
    context: { resume: build }
    prompt: |
      A reviewer found these problems. Fix them.
      $review.output
```

`review` sees only the code. `fix` continues where `build` stopped, and still knows why it did what it did.

## Choose

| `context:` | The node starts with | Use it for |
|---|---|---|
| not set | the session of the agent node before it. In a parallel layer, a new one | short chains of steps. On Codex, naming the node [costs less](#what-a-resume-costs-on-codex) |
| `fresh` | a new session | a reviewer, or any judgment that must not lean on earlier reasoning |
| `{ resume: <node> }` | the conversation that node ended with | going back to an earlier conversation |
| `same` | this node's own last session | a node that works in rounds, or again on the same item |
| `shared` | as when not set, also at the start of an included workflow. An error in a parallel layer | continuing the caller's conversation in an included workflow |

A session costs tokens each time it is continued. What the next node needs to know is often better passed as [data](/reference/variables/): it is shorter, you can see it, and it survives a lost session.

Details of the default: the node must run on the same provider as the one before, else it starts new. Nodes that run [in parallel](/guides/order-and-conditions/) start new, and so does the next node after them. The first agent node of an included workflow starts new.

**The default does not survive a pause or a resume.** After a `wait:`, a usage limit or `archon workflow resume`, the next node starts new, without a warning. If it must remember, name the node: `{ resume: <node> }` is kept.

## Go back to a named node

`context: { resume: build }` starts the node with exactly the conversation `build` ended with. Several nodes can resume the same one, and none of them sees what another added in parallel.

- The named node must be an agent node that runs before this one. It may also be an `include`, which stands for the node that it returns, or a `loop` whose rounds end in one agent node, which stands for that node in the last round.
- Both nodes must run on the same provider.
- **It never falls back to a new session.** If the session is gone, the node fails.
- When two nodes in a row resume `build`, the second continues what the first left. When they run in parallel, each gets its own copy, and a later node that resumes `build` sees neither of them.

### What a resume costs on Codex

A node that continues a session reads the whole earlier conversation again. Most of it is cheap when it comes from the provider's prompt cache, but on Codex a copy of a session starts without that cache. So on Codex a node with `context: { resume: <node> }` adds to the session itself when no other node can use it. In the example above, `fix` continues the session of `build`.

**In a chain of steps on Codex, name the node.** Give each later step `context: { resume: <first node> }`. A node with no `context:`, or with `shared`, always works on a copy and reads the conversation at full price.

A node that names its source still gets a copy, at full price, when:

- another node could start from the same session: a parallel one, or one in between that continues it by default
- the session belongs to a loop, or is also saved with `same` or `persist_session`
- the node is inside a `loop`, or in an included workflow that runs with `fan_out`
- it is a retry, or a second try after an answer that did not fit `output_format`
- it is the first step to resume that session after a pause or `archon workflow resume`

`persist_session`, and `same` when it picks up a session from an earlier run, also work on a copy. The node starts with the same conversation either way. Claude and Pi always make a copy for `{ resume: <node> }`.

## Continue the node's own session

`context: same` is for a node that runs more than once:

```yaml
name: until-ready
description: Build, check, and let the builder correct its own work
nodes:
  - id: rounds
    loop:
      max_iterations: 4
      until_bash: 'result=$check.output; [ "$result" = PASS ]'
      nodes:
        - id: build
          context: same
          prompt: |
            Implement this change. $ARGUMENTS
            The last check said: $LOOP_PREV.check.output
        - id: check
          depends_on: [build]
          bash: if npm test >&2; then echo PASS; else echo FAIL; fi
```

The node continues, in this order: its session from the round before; else the last session that this node of this workflow had on the same [item](/guides/items-and-stages/), in any run; else a new one.

If the node now runs on another provider or model, it starts new and the run says so. Do not use `same` for a reviewer: it tends to defend what it said before.

Without `context:`, the first agent of a round continues the last session of the round before. Set `fresh_context: true` in the loop to start each round new.

A node after the loop does not continue a session from inside it, unless it names the loop: `context: { resume: rounds }`.

## Remember across the runs of a chat

`persist_session: true` on an agent node, or `persist_sessions: true` on the workflow, continues the node's session when the same workflow is started again **from the same chat**.

A run from the command line belongs to no chat, so there it does nothing, unless you name one with `--conversation <id>`. For work on an issue, use `context: same`.

Two runs at the same time each work on a copy. The one that ends last is what the next run continues. `context: fresh` on a node switches this off for the node, and a node cannot have both `same` and `persist_session`.

## Continue a caller's session in an included workflow

An included workflow cannot name the caller's nodes. Declare an input for the session:

```yaml
name: address-review
description: Continue the caller's builder to fix review findings
inputs:
  builder: { session: true }
  findings: { required: true }
nodes:
  - id: fix
    context: { resume: $INPUTS.builder }
    prompt: Fix these findings. $INPUTS.findings
```

The caller passes the node's id, not a reference to its output:

```yaml
- id: address
  include: address-review
  depends_on: [review]
  with: { builder: build, findings: $review.output }
```

Such a workflow runs only through `include:`, and not with `fan_out`.

## When a session is gone

A provider can lose a session, for example when its files were deleted or the run continues on another machine.

- **Claude, Codex and Pi:** the node starts new and the run shows a warning.
- **`{ resume: <node> }`:** the node fails, on every provider.

Two cases on Codex are not a lost session, and the node fails on every try:

- **The conversation is archived.** Run `codex unarchive <id>`.
- **Only the files of an earlier run are gone.** A conversation continued across runs also needs the files of the runs before. Reset the saved session, as below.

To forget the saved sessions of `same` and `persist_session`, so that the next run starts new:

```bash
archon workflow reset-sessions --workflow <name> --scope <conversation-id>
archon workflow reset-sessions --workflow <name> --scope item:<item-id>
archon workflow reset-sessions --workflow <name> --all-scopes
```

`<item-id>` is the item's `id` in `archon item list --project <project> --json`, not the key you gave to `--item`.

To make a lost session harmless, let the node write what it learned to a file, and tell the next node to read it.
