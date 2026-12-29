---
name: archon-cli-manage-run
description: Inspect, control, and resolve Archon workflow runs: list/get/status, answer by ref, pause, cancel vs abandon, resume, restart, and the items runs belong to. Read when a run is paused, failed, or the user asks about one.
---

# Managing runs

Every run-control verb, what it actually does, and the gate semantics that are
easy to get wrong. Project listings scope by cwd; full run IDs remain globally
addressable.

## Output contract

- `--json` → one clean JSON object on stdout; logs suppressed. Use when parsing.
  A command whose usage does not show `[--json]` refuses it.
- No flag → human-readable text; diagnostics on stderr.

## Overriding models for one run

When the user asks to run on different models for a specific run, rebind the
tier keywords or aliases at launch. The persistent config stays untouched:

```bash
# Rebind one or more tiers / @aliases for this run only; repeat per binding
archon workflow run --workflow <workflow> --project <project> --branch fix/x --message "..." \
  --model large=codex/<model> \
  --model small=minimax/MiniMax-M3
```

Spec format: `<tier|@alias>=<spec>`. An Archon agent prefix (`claude/`, `codex/`,
`pi/`) selects that agent, so `large=codex/<model>` runs on Codex. Any other
`<vendor>/<model>` ref selects Pi: `small=minimax/MiniMax-M3` and
`small=pi/minimax/MiniMax-M3` are the same binding. An unqualified model keeps the
binding's current provider, so an `@alias` nobody configured needs a prefixed spec.
A tier other than `small`, `medium` or `large` is refused.

Verify before dispatching real work:

```bash
# dry-run prints each node's resolved provider/model without AI spend
archon workflow dry-run <workflow> --message "test" --model large=...   # see 'runs on:' lines
```

For reusable alternate setups, prefer a config layer instead of long flag lists
(see `../setup/setup-and-config.md`, "Alternate config layers").

## Verbs

| Goal | Command |
|---|---|
| List recent runs (this project) | `archon workflow runs --json` |
| Across all projects | `archon workflow runs --all --json` |
| Filter by status / cap rows | `archon workflow runs --status running --limit 50 --json` |
| What failed since a time, by status or by its boolean outcome, and why | `archon workflow runs --since 7d --failed --json` |
| Runs that completed with a named outcome since a time | `archon workflow runs --since 7d --outcome <name> --json` |
| One run's status/error | `archon workflow get <run-id> --json` |
| One run with per-node detail | `archon workflow get <run-id> --verbose --json` |
| One run with raw event rows | `archon workflow get <run-id> --verbose --events --json` |
| List a run's artifact files | `archon workflow artifacts <run-id> --json` |
| Read one artifact | `archon workflow artifacts <run-id> <path>` |
| List registered projects (and their `--project` keys) | `archon project list --json` |
| Register this checkout before its first run (`--folder` for a non-git directory) | `archon project add --path . --json` |
| Rename a project | `archon project rename --project <id\|name> --name <name> --json` |
| Follow a repository its forge renamed or transferred (`archon doctor` prints the command). Also changes the git remotes in the project's checkout that point at the old one | `archon project rename --project <id\|name> --name <name> --repository <owner/repo> --json` |
| Move a project to another checkout path | `archon project move --project <id\|name> --path <path> --json` |
| Active runs (this project) | `archon workflow status --json` |
| Active runs (all projects) | `archon workflow status --all --json` |
| Active runs whose recorded owner on this host does not answer | `archon workflow status --lost --json` |
| Failed runs nothing has adopted or superseded | `archon workflow runs --open --json` |
| One item's runs, open questions and answers | `archon workflow runs --item <key> --json` |
| Block until the run ends or needs attention | `archon workflow wait <run-id> --json` (or `--item <key>` for any run on the item, live or waiting to start) |
| Every run that needs someone (this project / all) | `archon workflow attention --json [--all] [--label k=v]` |
| The queue item one run stands for | `archon workflow attention <run-id> --json` |
| Everything that needs someone, as it happens | `archon workflow attention --watch --json [--all] [--label k=v]` (each line has `needs`: `answer`, `look` or `nothing`; `--notices` adds runs that completed, were cancelled or resumed, and the notices runs emitted) |
| Every change in the queue, for a program that syncs it | `archon workflow attention --watch --protocol --json [--all] [--label k=v] [--after <cursor>]` |
| Classify an item without answering it | `archon workflow label --ref <ref> --set k=v [--unset k] --json` |
| Read one item by its ref, as the list shows it | `archon workflow attention --ref <ref> --json` |
| Answer an attention wait or an ask by its ref | `archon workflow answer --ref <ref> [--choose <id>... \| --recommended] [--text <t>] [--as <name>] --json` |
| Withdraw an ask a completed run left (it has no `run`) | `archon workflow withdraw --ref <ref>` |
| End a stalled turn on a running run, keep the run | `archon workflow end-turn --run <run-id>` (or `--project <p> --item <key>`) |
| Remove a container an ended run left behind (`container_leaked` in attention) | `archon workflow release-container --run <run-id>` |
| Pause a running run before its next node (it keeps its slot and item) | `archon workflow pause --run <run-id>` (or `--project <p> --item <key>`) |
| Stop a running run (its live owner first), or a `pending` one before it starts | `archon workflow cancel --run <run-id>` (or `--project <p> --item <key>`) |
| Drop a start still `queued` for its resource, which has no run yet (its request id is the `runId` that `workflow run --no-follow --json` prints) | `archon trigger withdraw --request <request-id>` |
| Take a refused start on no item that nobody wants off attention, without starting it | `archon trigger withdraw --request <receipt-id> --binding <binding-id>` |
| Mark paused/failed/orphaned run cancelled | `archon workflow abandon --run <run-id>` (or `--project <p> --item <key> [--all]`) |
| Resume a failed, paused or killed `running` run from completed nodes | `archon workflow resume --run <run-id>` (or `--project <p> --item <key>`) |
| Start a stopped run again from its record, as a new run that replaces it | `archon workflow restart --run <run-id>` (or `--project <p> --item <key>`) |
| Record a decision on an item with no question asked (later stages read it with the answers) | `archon ruling record --project <p> --item <key> --text "<decision>" --json`; read `unreached`: starts already waiting on the item that run without it. `archon ruling withdraw --ruling <id>` withdraws one |
| Record the branch an item lands on (create it first with `--from`) | `archon landing record --project <p> --item <key> --branch <name> [--from <remote>/main] --json`; every later fresh run on the item, and on its `part_of` members that record none, is cut from it |
| Link two items of a project (`depends_on`, `part_of`, `duplicate_of`, read from `--item` to `--to`) | `archon link record --project <p> --item <key> --kind <kind> --to <key> --json`; `archon link withdraw --link <id>` withdraws one |
| End an item: nothing more happens on it (its stop and the refused starts already on it leave attention) | `archon item end --project <p> --item <key> --reason "<reason>" --as <you>`; `--as` records who ended it. A refusal `item_active` names what is still live on it |
| Put an item's queued starts ahead of ordinary ones | `archon item priority-set --project <p> --item <key>`; `archon item priority-withdraw --project <p> --item <key>` removes it |
| Set what an item is called | `archon item title-set --project <p> --item <key> --title "<title>"` |
| Record the change (pull request) proposed for an item, so a run's end reads its merge from the forge | `archon item change-record --project <p> --item <key> --change <ref>` |
| Record a merge of an item's change that Archon did not see | `archon item merge-record --project <p> --item <key> --change <ref> --at <ISO>` |
| Stop new runs starting on the install, a project or an item | `archon hold set --install \| --project <p> [--item <key>] --reason "<why>"`; `archon hold withdraw` with the same scope (and the `--set-id` `hold set` printed) starts what it kept |

`--item <key>` on `wait`, and `--project <p> --item <key>` on `cancel`, `abandon`, `pause`,
`resume` and `restart`, refuse when several runs match; `--all` acts on all of them
(`restart` has no `--all`). These five take `--run` with the run's full id, from any directory; a short id from `workflow runs` is
refused, so read the id from `workflow runs --json`. Their refusals exit 2 with
`{ ok: false, refusal: { code, message } }`; branch on `code`. The CLI reference
(https://archon.diy/reference/cli/) has every flag.

## Answering a decision well

An attention item is a question a run cannot settle. Most are written to be answered
by whoever is on top of the runs, which is often you, not the user. Answer the ones
the user's standing direction already decides; bring the user only the ones that are
unclear, risky, or outside what they have told you.

1. Read the whole item: what is being decided, why it matters, the recommendation
   with its evidence and what would change it, the choices and what each does, and
   what happens if nobody answers. Open the evidence links before agreeing.
2. Choose one of the declared choices. When none fits and the item offers `other`,
   choose it and say what to do instead.
3. Give a reason in the text. Workflows record the answer's text with the decision,
   and some write it down as a ruling: the SDLC build queue and merge items owned by
   a build add it to the issue body as a dated "Current scope" section that later
   rounds work from. A bare choice teaches the next round nothing.
4. Answer by the item's ref:

   ```bash
   archon workflow answer --ref <ref> --choose <choice> --text "<reason>" --json
   ```

   The ref names the pause you read (`<run-id>:<occurrence>`). If the run has moved to
   a different pause, the answer is refused as `item_moved` with the ref of what it
   asks now, instead of landing on a question you never read.

## Answer, then continue

`answer --ref` **records the answer and stops**: it does not execute the run in your
shell. The answered pause is a due continuation: a running `archon serve`, or
`archon workflow wake [--watch]`, continues it without anyone resuming by hand. The
result's `continuation.kind` says whether one will:

- `scheduled`: a waker continues the run. Do not resume it.
- `not_scheduled`: no waker runs on this install. Run its `resumeCommand`, or start a waker
  with a command from its `wakeWith`.
- `waker_unknown`: it cannot be known. Read the run with `archon workflow get <run-id>`, and
  run `resumeCommand` only if it stays paused.
- `not_continuable`: no waker takes the run up, as for a container run (including a
  container write-back). Run its `resumeCommand`.



A `wait: attention` pause (an `ask` item in `workflow attention`, `attention.kind: "attention"` on the run) is answered in the `form` it reports,
with the `options` ids it lists:

```bash
archon workflow answer --ref <ref> --text "done" --json                  # message
archon workflow answer --ref <ref> --choose use-dev --json               # approval/select
archon workflow answer --ref <ref> --choose a --choose b --json          # multi_select
archon workflow answer --ref <ref> --recommended --text "why" --json     # the recommendation
```

`--recommended` is refused when the item has no recommendation. Text
goes in `--text`. `--as <name>` records the name you declare as the answerer, which is
how an agent's answers are told from a person's later. It is recorded on attention
waits and asks. In the `approval` form `reject` is an answer and does not cancel the
run. Answer only what the user actually decided; an undeclared option is refused.

To work the whole queue instead of one run, `archon workflow attention --json` lists
every item that needs someone, each with its `kind`, `ref`, `form`, `options`,
`labels`, typed `project`, `item`, `priority` and its `run`: the paused run's `id`,
`occurrence` and pointers to its transcript and artifacts. Answer an item by its
`ref` exactly as above. An ask with no `run` was left by a completed run, so nothing
is paused on it: answer it with `answer --ref <ref>` too, or close it unanswered with
`withdraw --ref <ref>`. A refusal exits `2` with
`{ ok: false, refusal: { code, ... } }`; branch on `code` (`takes_no_answer` carries the
item and what moves it, `not_permitted` means only the run's starter or an admin may act). Labels are the user's routing data:
`--label ci=other` selects one class, and `workflow label --ref <ref>` writes a
classification without answering. Archon never routes by them.

Only `ask` (a question or approval a live run holds, or an ask a completed run left)
takes an answer, and
its lines carry `needs: "answer"`. A `stopping` item (a cancelled run its executor has not
stopped yet) needs nothing and closes by itself. Every other kind is `needs: "look"`: read the item
and the run, then act with the verbs above. The kinds name what happened, for example
`run_failed`, `stopped`, `owner_lost`, `refused_start`, `stalled` or
`usage_limited_start` (a queued start a provider usage limit holds until `resetAt`;
the first drain after the reset decides it again).

An item of kind `usage_limit` asks nothing. Its run hit a provider usage limit that
reported a reset time, or a rate limit that outlasted its retries, and waits until then. A node that failed only downstream of the
limited one, such as an `all_done` node reading its output, does not turn the wait into a
failure. At the reset, a continuation host (`archon serve`, `archon workflow wake`, or
the CLI process that started the run) runs the failed nodes again. Cancel or abandon the
run to stop it.

A workflow can ask several independent questions at once by fanning out one child run
per question. Each child is its own item, with its own `ref`, and its
`run.fanOut.parentRunId` names the parent. `attention <parent-run-id>` returns only the
first open child, so list the queue to find them all, and answer each child by its own
`ref`. Answers can arrive in any order; the parent stays paused until every child
finishes.

`workflow wait` follows one run whose id you hold. If the shell that called it times
out, run it again: the run is unaffected. Never cancel or abandon a run to unstick a
wait.

To follow every run in scope,
including runs started later by triggers, schedules or other sessions, run
`archon workflow attention --watch --json --all` as a background task. It prints a
JSON line only when someone has to act. That is the default: without `--protocol`
there are no heartbeat or sync lines, so every line is worth a turn. Each `attention` line is an item that needs
attention, carrying the same item the list returns, so treat it as a wake and answer by
its `ref`. `resolved` means an item you were sent no longer needs
you, and `terminal` means a run failed or completed with `outcome: "failed"`; a failed outcome carries `reason`, the run's own short account of why, and `archon workflow get <run-id>` prints a `Reason:` line for either. The items already open come first, so a
restarted watch needs no cursor.

Read the watch unfiltered. In an agent shell do not pipe it through `grep`, `head` or
any other filter: the shell's `grep` may hold every line until the watch ends, so an ask
arrives late or never. If a JSON line is too long for your harness to show, drop `--json`:
the text form prints each ask as a short block with its labels, the question's first
line, the recommendation and its reason, what each option does, and the exact answer
commands by its ref (and the `--recommended` form when there is a recommendation), so
you can answer from the watch alone. `archon workflow attention
<run-id>` prints the whole question when you need it.

A program that keeps its own copy of the open set adds `--protocol`: the stream then
also writes `ready` after the open set, a `bookmark` heartbeat, and a line for every
run that ends or resumes, and `--after <cursor>` replays what came after a cursor. A
cursor names a feed event, not a line, and one event can emit two lines with the same
cursor. `--after` skips the whole event, so checkpoint on a `bookmark` line you
handled, or on the cursor before an event you handled only partly, and accept
duplicate lines on replay. Exit `4` means the `--after` cursor is not one this install
can read: start the watch again without `--after`.

`resume` always hands the run to a background process and returns once that process
has claimed it, after engine acceptance clears the old pause; it never runs the
workflow in your shell. `--json` prints `{ ok: true, runs: [{ runId, workflowName,
from }] }`. Follow the run with `workflow wait <run-id>` or `workflow logs <run-id>
--follow`; a new pause is still reported. If the claim is unconfirmed after 60 seconds,
inspect the run before retrying; the background process may still continue.

A refused resume exits `2` and leaves the run unchanged. Under `--json` it prints
`{ ok: false, refusal: { code, message, final, ... } }`; branch on `code`, never on the
message. `final: true` means resuming again cannot work until something else changes
the run: answer it (`awaiting_answer`), restart it from its record with the
`restartCommand` it carries (`not_resumable`, `checkout_missing`, a gone
`checkout_released`), abandon it, or resume it on the host the message names
(`not_continuable_here`). `final: false` means retry once the work in the way ends:
a live owner (`live_owner`), an owner that cannot be asked (`owner_unreachable`), a
claim another process won (`already_continuing`), a busy resource, held item or
checkout (`holderRunId` names the holder), a full run limit, or a hold (`held`).

## Restart a stopped run

`archon workflow restart --run <run-id>` starts an ended top-level run again from its
record, as a new run without its completed nodes: the same workflow, message, inputs,
definitions source, item, base branch, run config, AI configuration and checkout
hand-off. Use it where resume cannot continue: a run that failed before its checkout
was prepared, a cancelled or abandoned run, a run whose worktree is gone. It is the
`restartCommand` a resume or abandon refusal carries. `--project <p> --item <key>`
restarts the item's stopped run: the one `workflow attention` lists for the item as
`stopped` or `run_failed`, and none once attention closed that entry (`workflow attention`'s
reference says when each kind closes). The stopped run keeps its status; the new run is recorded as
replacing it, so the item moves on to it.

The new run always starts in a background process, in a fresh worktree of the
project's registered checkout (never the directory you typed the command in), and is
admitted like any start: capacity, holds and checkout. `--json` prints `{ ok: true,
runs: [{ runId, workflowName, receiptId, status, newRunId, start }] }`. When `status` is
`admitted`, follow `newRunId` with `workflow wait` or `workflow logs --follow`. When it is
`queued`, no run has `newRunId` until the start is admitted: check it with
`archon workflow get <newRunId>`. When it is `pending`, the start waits to be prepared and
`newRunId` is null: check it with `archon trigger inspect <receiptId>`. A refusal exits `2`:
`not_terminal` (resume or abandon it first), `sub_run` (restart its parent), `pr_head`
(only a new event its binding matches starts it again), `source_missing`,
`project_missing`, `no_start_user`, or `refused` when admission or preparation refused
the start, with its `reason`; fix the cause and restart again. On `start_not_prepared`
(`workflow run`, `item order` and `trigger retry` answer it too) the start is recorded but
did not begin: never start it again. `reason` says why, `retry.by` who tries it again, and
`retry.command` tries it now. To change inputs or the
workflow, use `archon workflow run --workflow <name> --project <project> --supersedes <run-id>` instead.

## A run an older version paused at a removed pause

An `unreadable` item with reason `removed_approval_gate` (an approval gate, interactive
loop gate, old sub-run or write-back gate) or `wait_without_pause_id` (an event or
attention wait from before pauses had an identity) was paused by a version before 0.20.
Nothing resumes, answers or fails it. Tell the user; with their decision, end it with
`archon workflow abandon --run <run-id>` and start the work again from a migrated workflow.

## Cancel vs abandon

- `cancel` ends a run some process executes, with its sub-runs, or a `pending` one before it starts.
  A start still `queued` has no run yet, so cancel refuses it: withdraw it with
  `archon trigger withdraw --request <request-id>`.
  Detached processes are stopped and confirmed gone before `cancelled` is recorded. When a
  server, a foreground run or a process that also executes another run is among them, nothing
  is stopped: cancel answers `stopping`, and each executor ends its own runs at its next status
  check. It works on a paused run while a node beside its gate still runs. When no process
  executes the run it refuses, changes nothing and points at `abandon`. Use this to kill real work.
- When a run ends (completed, failed or cancelled) and the engine cannot confirm the
  processes its host `bash:` or `script:` nodes left are gone, it sets a run hold: the
  run keeps its resource slots and checkout, so the next start on them stays queued.
  `archon hold list` and `workflow attention` show it, naming the processes. Find them
  with `lsof` on the run's checkout, stop them, then `archon hold withdraw --run <run-id>`
  starts what waited.
- `abandon` is for paused or failed runs, or a "running" row whose owner is gone
  (crashed host). If a detached owner still answers on this host, it stops it first, like
  `cancel`; for a process that must stay it refuses and names the `cancel` that works. If none answers, it records `cancelled` and prints the host and pid the
  run recorded; when that host is another machine, check there before abandoning.
  It also removes the worktree the run created, uncommitted files included, and keeps
  the branch (a branch with no commits is deleted). Commit or copy anything you need from the worktree first. When stopping
  the owner could not confirm its processes gone, abandon keeps the checkout for you to
  inspect instead.

## A stalled turn: end-turn, cancel or resume

An agent or loop node can sit open on a provider tool call or reported background
command that never finishes, such as a `while true; do ...; sleep 30; done` poll. The
idle watchdog does not fire while that work is open. After
`workflows.toolCallAttentionMs` without progress (30 minutes by default), the run raises
`stalled_tool_calls` attention. The run stays `running`. `workflow attention` and its
`--watch` stream list it as a `stalled` item, one per stalled stream, naming the node
(`run.node`), since when it is quiet (`quietSince`) and each open call (`calls`, with the
shell command in `title` when the provider gives it). It takes no answer and closes when
the calls progress or the run stops running. `workflow wait <run-id>` returns it as `attention.kind: "stalled_tool_calls"`, and `workflow status` prints it
under the run.

The engine first asks the agent: it writes a short factual message into the same
session, up to `workflows.stallMessageLimit` times (2 by default, one threshold apart),
and never ends the call. `workflow status` shows `Engine: [node] engine sent the stalled
session a message (1 of 2)`, or the provider's refusal when it refused one, and
`workflow logs` prints each message with its text. The agent reads it at its next step,
so it cannot reach a tool call that never returns. Any provider whose capabilities
declare `turnMessages` takes it (Claude and Codex today, and a plugin that declares it);
one that does not records that it cannot. `stallMessageLimit: 0` sends and records
nothing. Set the limit in global or repository config; a run config file refuses it.

- **Stop the one process** an open call names, when only that command hangs. The node
  continues with its work intact, so prefer this over `end-turn`, which discards the
  turn's unfinished work.
- **`archon workflow end-turn --run <run-id>`** when the stalled work is done or useless and
  the rest of the run is worth keeping. It records a request; the live owner checks
  about every ten seconds and ends that turn if the same stall is still there. The
  attempt fails as `timeout`, and the node's retry policy decides what happens next.
  By default that is a fresh attempt, which can stall the same way. Exit `0` means the
  request was recorded, not acted on: follow with `workflow wait <run-id>`. It refuses
  (exit 2, with a `refusal.code`) a run that is not `running` or has nothing stalled.
- **`cancel`** when the whole run should stop.
- **`resume`** refuses a running run whose owner still answers, which a stalled run's
  does. Use it once the run has failed or paused, for example after an ended turn
  exhausts its retries.

A silent turn with no open tool or background work is a different case: its node's
`idle_timeout` fails it as before, with no request needed.

## Judging a finished run

A terminal run is not a good run. The three JSON modes expose different data:

| Command | Read |
|---|---|
| `get <id> --json` | top-level `completed_outcome` (set only once the run completed), the boolean form's `outcome` (`succeeded`/`failed`), and `leave_behind.artifactFiles` |
| `get <id> --verbose --json` | ordered `nodes` summaries and parse warnings |
| `get <id> --verbose --events --json` | raw `events` rows |

`returns.outcome` selects a boolean or a string enum from the return node, but the
run stores only the resulting top-level outcome. It does not expose the authored field name
(`green`, `ready`, or `rooted`) as another top-level property. Locate the report
through `leave_behind.artifactFiles`, then read the artifact before reporting to
the user.

A completed `workflow:` fan-out node is not completed child work: under the default
`join: all_done` it completes once every child is terminal, whatever each child's
result. When some slots did not complete, `workflow get <run-id>` prints a
`Fan-out work:` line with the tally and those slots' outcomes. The full per-slot record (`completed`, `failed`,
`not_started`, or a `cancelled_*` outcome naming who cancelled it) is
`terminal_record.nodes[].fan_out_outcome` with `--json`.

Report outcomes with their evidence: "completed, review verdict ready:false,
2 findings remain, report at <path>" beats "done".

## Discoveries: the SDLC pack's out-of-scope findings

A convention of the SDLC pack's workflows (such as `archon-ship`, `archon-deliver`
and `archon-review`), not of workflows in general. Their review lenses
record proven findings that fall outside the run's accepted scope as discovery records
instead of blocking findings: raw per-producer files at
`<artifacts>/discoveries/*.json` (records of `title`, `claim`, `evidence`, `relation:
unrelated | scope_conflict | note`, `source_node`), consolidated by the review into
the verdict's `discoveries` records and a readable `discoveries.md`.

The run that found them files nothing. Its terminal report counts them and names their files, and
`archon-discoveries` later decides every recorded discovery across finished runs:
file an issue with a full brief, track it on the open issue that already covers it,
drop it with a reason, or ask a maintainer. Run that drain rather than filing
discoveries by hand (see `queues.md`, "Discoveries drain").

When the user asks about one run's discoveries before a drain has run:

1. When the report's Discoveries line counts any, open
   `discoveries.md` (find it through `leave_behind.artifactFiles`).
2. On a failed run, also check the raw `discoveries/*.json` records: consolidation
   runs late, so a run that died mid-flight can hold records no report mentions.
3. Tell the user what the run found. Do not re-litigate the verdict from them:
   `unrelated` and `note` records never affected the run's readiness.

## When a run looks wrong

- Paused unexpectedly → `get --verbose`; look at the failing node's error and the
  run's `attention` (an `unreadable` one names its `reason`).
- Failed mid-flight → fix the cause if you can name it, then `resume --run <run-id>`
  (background task). Resume skips completed nodes.
- A "running" row with nothing alive → `workflow status --lost` lists runs whose
  recorded owner on this host does not answer, and attention shows them as
  `owner_lost`. Verify the process is truly gone, then `resume` or `abandon`.
- `archon workflow logs <run-id>` prints the run's transcript and `archon workflow
  artifacts <run-id>` lists its artifacts. `archon doctor` checks the installation itself.
