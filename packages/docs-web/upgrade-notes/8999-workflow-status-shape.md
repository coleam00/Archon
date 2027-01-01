## `workflow status --json` prints a new shape (issue 8999)

**What breaks.** Scripts and agents that read `archon workflow status --json`. It printed the
stored row of each run. It now prints the document of `workflow runs --json` (issue 8993) for the
running and paused runs, with what this command adds. `holds`, `heldStarts`, `ownerFilter` and, on
each run, `owner` and `notice` have not changed.

**A `jq` filter for an old name gives `null` and does not fail.** A check for runs that need
attention then finds none.

**Beside the runs**

| Before | Now |
|---|---|
| | `ok: true` |
| `runs`: at most 50, without a word about the rest | The same runs, newest start first. New beside them: `total`, `counts` and `next`. The rest is `workflow runs --status running --status paused --after <next>`, with the same project or `--all` |
| | `degraded`: the runs that could not be read. Before, one such run failed the whole command |
| `scopeFallback` | Gone. `project` says what was listed: `{ id, name, key }`, or null for the whole install |
| `holds`, `heldStarts` | The same |
| `ownerFilter` | The same. With `--lost`, `runs` has every lost run of the install or project, `total` counts them and `next` is null. `counts` still counts every run by status |

**Each run** has the fields of a run in `workflow runs --json`, under the same names; the table of
issue 8993 has the old name of each. Beside them:

| Before | Now |
|---|---|
| `owner`, `notice` | The same |
| `attention`: one object, or null | `attentionItems`: what `workflow attention` says the run itself needs, as a list. Empty when it needs nothing. `workflow get` has this field too |
| `event_wait_ref` | `waits.ref` |
| `metadata.wait` | `waits.on`, with `waits` as `workflow get` has it |
| `nodes`, with `--verbose` | `nodes`, as `workflow get <id> --verbose --json` gives them |
| `events`, with `--verbose --events` | Gone: `workflow get <id> --events --json` |
| `working_path` | Gone: `checkout.path` in `workflow get <id> --json` |
| The rest of `metadata` | Gone: it is internal |
| | `unread`: which of `attentionItems`, `waits.capacity` and `nodes` could not be read this time. Each of them is null then. Normally `[]` |

**Also different**

- `--events` is refused as a flag the command does not know.
- In a folder that is no git repository, `--json` lists the whole install with `project: null`. It
  failed before. Without `--json` the command still fails there, unless you pass `--all`.
- With `--verbose --json`, a run whose events do not read no longer fails the command: its `nodes`
  is null.
- Without `--json` the text is the same, but a run that cannot be read is named in a last line,
  `Could not be read:`. Runs that started in the same second can stand in another order.

**How to see it.** List the files that call the command, then the old names in them:

```bash
grep -rlE "workflow['\", ]+status" .archon scripts ~/.archon/workflows |
  xargs grep -nHE -e '\battention\b|scopeFallback|metadata|--events|userId|conversationId' \
    -e '_(id|name|title|key|message|at|ref|origin|type|nodes|outcome|path|root|index|baseline)\b'
```

Name the folders where your own scripts and workflows are.

**What to do.** Change each name as the tables say. The active runs that attention lists, for
example, are now:

```bash
archon workflow status --all --json |
  jq '.runs[] | select(.attentionItems != []) | {id, workflow, needs: [.attentionItems[]?.kind]}'
```
