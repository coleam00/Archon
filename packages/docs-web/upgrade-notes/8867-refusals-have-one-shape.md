## A refusal with `--json` has one shape and exits 2 (issue 8867)

**What breaks.** Commands that refuse now print
`{ "ok": false, "refusal": { "code", "message" } }` and exit 2, with and without
`--json`. Before, many exited 1 and put a code such as `not_found` in `error`.
Exit 1 now means that the command was used wrongly, that Archon failed, or that a
check such as `validate` found problems. `error` is always text. Only `state` and
`forge` keep answers of their own.

This also changes the exit code given in "A fire fails when nothing will do its
work": a fire whose start was refused, withdrawn or replaced now exits 2. One whose
run failed or was cancelled still exits 1.

"Fields" are what stands beside `refusal`. Every call in the last column exits 2.

**Runs and items**

| Call | Before (all exit 1) | Now (all exit 2) |
|---|---|---|
| `workflow get <id>`, unknown | `{ ok, runId, error: "not_found" }` | `unknown_run`. No fields: `runId` is gone |
| `workflow get <id>`, whose start ended without a run | the same, with `message` and `start` | `unknown_run`, whose message says how the start ended, with `refusal.start`. No fields: `runId` is gone |
| `workflow attention <id>`, unknown | `{ ok, runId, action, error: "not_found" }` | `unknown_run`. Fields: `runId`, `action` |
| `workflow wait <id>`, unknown | `{ ok, runId, action, error: "not_found" }`, with `message` and `start` when a start had the id | `unknown_run`. Fields: `runId`, `action`, and `start` when a start had the id |
| `workflow artifacts <id>`, unknown | `{ ok, runId, error: <text> }` | `unknown_run`. Fields: `runId` |
| `workflow artifacts <id>`, a start that still waits | `{ ok, runId, error: <text> }` | `not_started`. Fields: `runId` |
| `workflow artifacts <id> <path>`, no such file, a directory, or outside the run's files | `{ ok, runId, error: <text> }` | `unknown_artifact`. Fields: `runId` |
| `workflow get`, `attention`, `wait`, `artifacts` with a short id of several runs | `{ ok, runId, error: <text> }`, with `action` on `attention` and `wait` | `run_ambiguous`, with the full ids in `refusal.candidates`. The same fields, but none on `get` |
| `workflow result`, either run unknown | `{ ok, runId, error: "not_found" }` | `unknown_run`. Fields: `runId` |
| `workflow result`, the `--project-of` run is in no project | `error: "no_project"` | `no_project`. Fields: `runId` |
| `workflow result`, a run of another project | `error: "other_project"` | `other_project`. Fields: `runId` |
| `workflow runs --item <key>`, unknown | `{ ok, error: "not_found", item, refused }` | The command is `item get` (issue 7960): `unknown_item`, with the refused starts in `refusal.refused`. No fields |
| `workflow runs --item-of <run>`, a run on no item, or unknown | `{ ok, error: "not_found", run }` | The command is `item get --run` (issue 7960): `no_item`. No fields |
| `workflow wait --item <key>`, unknown | `{ ok, action, item, reason: "not_found", error: <text> }` | `unknown_item`. Fields: `action`, `item` |
| the same, the item does not read | `reason: "unreadable"` | `item_unreadable`. Fields: `action`, `item` |
| the same, outside a project | `reason: "no_project"` | `no_project`. Fields: `action`, `item` |
| the same, nothing live | `reason: "no_run"`, `runs` | `no_run`, with `refusal.runs`. Fields: `action`, `item` |
| the same, every start it waited for ended without a run | `{ ok, action, item, results }`, each result with `error: "not_found"` | `no_run`, with `refusal.runs`. Fields: `action`, `item`, and `results`, each with a `refusal` `unknown_run` in place of `error` |
| `workflow notice`, refused | `{ ok, action, error: <text>, reason }` | `invalid`, `run_not_running` or `run_limit`. Fields: `action` |

When `workflow wait --item` waited for several starts and only some ended without a
run, it still exits 0 or 3, and each of those results has `refusal` in place of
`error`.

`workflow get` still exits 1 when it cannot read a run's events. Its `error` was the
code `workflow_events_unavailable`, with the text in `message`. Now `error` is the
text, and `message` is gone.

**Projects and metrics**

| Call | Before | Now (all exit 2) |
|---|---|---|
| `workflow attention --project`, unknown or ambiguous | 2, `{ ok, action, error, refusal }` | the same without `error` |
| `metrics --project`, unknown or ambiguous | 1, `{ ok, error }` | `unknown_project` or `project_ambiguous` |
| `metrics --by-model <node>`, `--by-dimension <key>` that nothing has | 2, `{ ok, error }` | `unknown_node` or `unknown_dimension` |

**Starts, triggers and events** (before: exit 1, `{ ok, error: <text> }`)

| Call | Now (all exit 2) |
|---|---|
| `start inspect <id>`, unknown | `unknown_start` |
| `trigger fire --rule`, unknown or ambiguous project | `unknown_project` or `project_ambiguous` |
| `trigger fire --rule` without `--project`, from a run in no project | `no_project` |
| `trigger fire --rule`, no such rule, or several files hold it | `unknown_rule` or `rule_ambiguous` |
| `trigger fire`, refused before anything is recorded: unknown run-as user, a rule that needs a finished run's checkout, an item of another project, inputs that name no item | `fire_refused` |
| `trigger fire`, a delivery id used before with other inputs | `delivery_conflict` |
| `trigger fire`, the start was refused, withdrawn, replaced by later work, or matched nothing | `refused`, `withdrawn`, `replaced` or `unmatched`. In `refusal`: `startId`, `receiptId` |
| `trigger remove <id>`, unknown, or in several files | `unknown_binding` or `binding_ambiguous` |
| `trigger schedule install`, the file has a clock or no schedule | `not_schedulable` |
| `trigger schedule install`, unknown run-as user | `fire_refused` |
| `schedule install` of `trigger`, `workflow wake` and `isolation cleanup`, and `home backup-schedule install`, another job is installed | `schedule_differs`. Fields: `action`, except on `trigger` |
| `event set`, `event remove`, unknown, or in several sources | `unknown_binding` or `binding_ambiguous` |
| `event source set`, `event source remove`, unknown, or in several files | `unknown_source` or `source_ambiguous` |
| `event source remove`, the source still has bindings | `source_in_use` |
| `event add`, no source, or several and none named | `no_source` or `source_ambiguous` |
| `event add`, `event set`, the source of the binding is not configured, or is in several files | `unknown_source` or `source_ambiguous` |
| `event add`, old source files not moved in yet | `not_moved` |
| `event source add`, already configured | `source_exists` |
| `event add`, `event set`, `event source add`, `event source set`, the source's plugin does not accept it | `source_refused` |
| `event move`, two files differ about one entry | `files_differ` |

`workflow run` and `workflow try`, while they follow their start, now exit 2 and not
1 when the start gets no run: it waits for the calling node's own run, was refused,
withdrawn, replaced or skipped, matched nothing, or does not read. The text on stderr
is the same. There is no `refusal.code`, because `--json` does not follow. A run that
started and failed still exits 1, and `archon chat` still exits 1 for all of these.

**Workflows and packs** (before: exit 1)

| Call | Before | Now (all exit 2) |
|---|---|---|
| `workflow list <name>`, unknown | `{ ok, error, errors }` | `unknown_workflow`. Fields: `errors` |
| `workflow dry-run <name>`, unknown, also where there are no workflows | `{ ok, error }` | `unknown_workflow` |
| `workflow types <name>`, unknown, or the name of several workflows | `{ ok, error }` | `unknown_workflow` or `workflow_ambiguous` |
| `workflow test <name>`, nothing to run | `{ ok, error }`, with `errors` when files failed to load | `no_fixtures`. Fields: `errors` when files failed to load |
| `validate workflows <name>`, unknown | `{ error, suggestions, available }` | `unknown_workflow`, with `suggestions` and `available` in `refusal` |
| `validate workflows --workflow-source`, no workflows in it | `{ error, source }` | `no_workflows`. Fields: `source` |
| `pack graph`, `pack bindings`, unknown pack | `{ ok, error }` | `unknown_pack` |
| `pack bindings`, the pack declares none | `{ ok, error }` | `no_bindings` |
| `pack bindings --only <id>`, not declared | `{ ok, error }` | `unknown_binding` |

**Any command, by who calls it** (before: exit 1, `{ ok, error }`)

| Call | Now (exit 2) |
|---|---|
| A command a chat member's assistant may not run | `not_permitted` |
| A command that can change the install, called from a dry run or a fixture | `dry_run` |

**How to see it.** Search your scripts and workflows for `not_found`, `no_project`,
`other_project`, `workflow_events_unavailable` and `.reason` next to an `archon`
command, and for tests of exit code 1 after `workflow get`, `workflow wait`,
`workflow result`, `workflow runs --item` (now `item get`), `workflow run`, `workflow try`,
`trigger fire`, `metrics` and `validate`.

**What to do.**

- Branch on `refusal.code` when the exit code is 2. An unknown run is `unknown_run`.
  `archon <command> --help` lists the codes of each command.
- `workflow get` prints no `runId` beside a refusal: it is the id you passed. How a
  start ended without a run is in `refusal.start`, not in `start`. The other commands
  keep their fields.
- A test for any exit code but 0 keeps working.
- In a script node, `item()` still returns null on a run with no item. `runResult`,
  `notice` and `trigger.fire` throw the same errors, with `exitCode` 2 for a refusal.
  The message of `runResult` and `notice` now ends with `<code>: <text>`. An item
  write in a dry run throws `ItemWriteError` with `exitCode` 2 and `reason` `dry_run`.
- If you update by hand and not with `archon update`, wait until no run is live. A
  script node of a run that started before the update can fail in `item()`.
- Write files made with `archon script preload` again.
