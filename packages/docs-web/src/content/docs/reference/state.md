---
title: State between runs
description: Read this when a run must remember something for the next run, or several runs share one list.
category: reference
area: workflows
audience: [user, operator]
sidebar:
  order: 3
---

`$ARTIFACTS_DIR` belongs to one run. What must outlive a run has two places: **state documents**, small JSON values that many runs can change safely, and **`$STATE_DIR`**, a plain directory for files.

| | State document | `$STATE_DIR` |
|---|---|---|
| Holds | One JSON value, up to 64 KiB | Any files |
| Runs at the same time | Safe: a write can refuse when the value changed | No locking: the last write wins |
| History | Every change, with the run and node that made it | None |
| Reach | The project, or the whole install with `--install` | The project |
| Use it for | Lists of what is done, counters, handing out work | Caches, downloads |

Archon puts neither into a prompt. Neither works in a container run.

What belongs to one issue or ticket is usually better read from the item's earlier runs: see [items and stages](/guides/items-and-stages/).

## Change a state document

In a Bun script, `state.update` changes a document in one call. Give it the name and a function from the current value to the next one. It returns the revision it wrote.

```ts
import { runId, state } from 'archon:script';

state.update('review/runs', (runs: string[] | null) => [...(runs ?? []), runId()]);
```

- Runs that change one document at the same time all take effect. When another write lands first, Archon calls your function again with the new value.
- **So the function must not act outside**: no forge call, no message, no file. It may run more than once.
- The value is `null` when the document does not exist or was deleted.
- The function must be synchronous. When it throws, nothing is written.
- The function cannot return `null`: that means no document, so the call refuses it and writes nothing. `state.delete` removes a project's document.
- When other writes keep landing first, the call gives up after a bounded number of tries. It throws and has written nothing.
- When the host refuses the write, for example because the value is too large or the name is not allowed, the call throws a `HostCommandError` and nothing was written. When the store failed or the host gave no answer, the same error means that the change may have been written.
- `{ install: true }` as the third argument changes a document of the whole install. `state.get` and `state.put` take it too; the other calls reach the project only.

## Use a state document in a workflow

Let the agent decide what to remember, and write it in a script. An agent that is told to add to a list may forget.

```yaml
name: review-new
description: Review one pull request and remember that it was reviewed
nodes:
  - id: seen
    runtime: bun
    script: |
      import { emit, state } from 'archon:script';
      emit(state.get('review/ledger').value ?? { seen: [] });
  - id: review
    depends_on: [seen]
    prompt: |
      Already reviewed: $seen.output
      Review one open pull request that is not in this list and return its number.
    output_format:
      type: object
      properties: { pr: { type: string } }
      required: [pr]
      additionalProperties: false
  - id: remember
    depends_on: [review]
    runtime: bun
    with: { pr: $review.output.pr }
    script: |
      import { input, state } from 'archon:script';
      state.update('review/ledger', (ledger: { seen: string[] } | null) => ({
        seen: [...(ledger?.seen ?? []), input('pr')],
      }));
```

A document that does not exist reads as `null` at revision 0. The first write creates it.

A name is 1 to 200 characters: lower-case letters, digits, `.`, `_` and `-`, in parts split by single slashes. Change capitals and other characters first when you build a name from a branch or repository. In a shell, use the commands:

```bash
archon state get review/ledger
archon state log review/ledger
archon state list --prefix review/
printf '{"ops":[{"op":"remove","path":"/seen/0"}]}' | archon state patch review/ledger
```

Outside a run, name the project with `--project`, or run it in the checkout.

## Change it without `state.update`

Bash, Python and an agent's shell use `archon state patch` and `put`. Each write makes a new revision.

- **`patch`** applies `set`, `remove` and `append` to the latest value. It is enough for adding to a list, or for a key that only you write.
- **`put`** replaces the whole value and needs the revision you read: `--if-revision <n>`, or `ifRevision` in a script. 0 means that it must not exist yet.
- **When you computed the change from what you read, pass the revision to `patch` too.** Otherwise you overwrite what someone changed in between.

When a write is refused, read and decide again.

## Hand out work

When several runs take work from one list, make each piece a document and let a run take its lease.

- `state.claim([{ name, ifRevision }, ...])` takes the first free document, in the order you give. `claimed` is null when none is free.
- `put` and `patch` take the lease with `--lease` and give it back with `--release-lease`, in the same write. `--held` refuses the write unless this run has the lease.
- A lease does not stop writes that ignore it.
- **A lease never ends because of its age.** It ends when its run completes, is cancelled or is abandoned. A failed run keeps it, because you may resume it. To free it, run `archon workflow abandon --run <run-id>`.

## Exit codes of `archon state`

| Exit | Meaning |
|---|---|
| 0 | Done |
| 1 | Wrong usage, or the store failed |
| 2 | `claim` found nothing free |
| 3 | The document changed, or another run has the lease. `reason` says which |
| 4 | The value is `null` or too large, or the patch does not fit |
| 5 | This `archon` opened another store than the one the run is in |

`archon workflow cleanup` removes old revisions but always keeps the latest.

## Use `$STATE_DIR`

`$STATE_DIR` exists before the first node starts. All workflows of the project share it, so use a folder of your own in it. It is outside the repository and survives the worktree.

Two runs that read a file, change it and write it back lose one of the changes. Use a state document, or add lines to the end of a file and never rewrite it.
