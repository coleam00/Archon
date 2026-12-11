---
name: archon-cli-manage-run
description: Inspect, control, and resolve Archon workflow runs: list/get/status, approve, reject, respond, answer, pause, cancel vs abandon, resume, and the items runs belong to. Read when a run is paused, failed, or the user asks about one.
---

# Managing runs

Every run-control verb, what it actually does, and the gate semantics that are
easy to get wrong. Project listings scope by cwd; full run IDs remain globally
addressable.

## Output contract

- `--json` → one clean JSON object on stdout; logs suppressed. Use when parsing.
- No flag → human-readable text; diagnostics on stderr.

## Overriding models for one run

When the user asks to run on different models for a specific run, rebind the
tier keywords or aliases at launch. The persistent config stays untouched:

```bash
# Rebind one or more tiers / @aliases for this run only; repeat per binding
archon workflow run <workflow> --branch fix/x "..." \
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
archon workflow run <workflow> "test" --dry-run --model large=...   # see 'runs on:' lines
```

For reusable alternate setups, prefer a config layer instead of long flag lists
(see `../setup/setup-and-config.md`, "Alternate config layers").

## Verbs

| Goal | Command |
|---|---|
| List recent runs (this project) | `archon workflow runs --json` |
| Across all projects | `archon workflow runs --all --json` |
| Filter by status / cap rows | `archon workflow runs --status running --limit 50 --json` |
| One run's status/error | `archon workflow get <run-id> --json` |
| One run with per-node detail | `archon workflow get <run-id> --verbose --json` |
| One run with raw event rows | `archon workflow get <run-id> --verbose --events --json` |
| List a run's artifact files | `archon workflow artifacts <run-id> --json` |
| Read one artifact | `archon workflow artifacts <run-id> <path>` |
| List registered projects (and their `--project` keys) | `archon project list --json` |
| Register this checkout before its first run (`--folder` for a non-git directory) | `archon project add --json` |
| Active runs (this project) | `archon workflow status --json` |
| Active runs (all projects) | `archon workflow status --all --json` |
| Active runs whose recorded owner on this host does not answer | `archon workflow status --lost --json` |
| Failed runs nothing has adopted or superseded | `archon workflow runs --open --json` |
| One item's runs, open questions and answers | `archon workflow runs --item <key> --json` |
| Block until the run ends or needs attention | `archon workflow wait <run-id> --json` (or `--item <key>` for any live run on the item) |
| Every run that needs someone (this project / all) | `archon workflow attention --json [--all] [--label k=v]` |
| The queue item one run stands for | `archon workflow attention <run-id> --json` |
| Everything that needs someone, as it happens | `archon workflow attention --watch --json [--all] [--label k=v]` (each line has `needs`: `answer`, `look` or `nothing`; `--notices` adds runs that completed, were cancelled or resumed, and the notices runs emitted) |
| Every change in the queue, for a program that syncs it | `archon workflow attention --watch --protocol --json [--all] [--label k=v] [--after <cursor>]` |
| Classify an item without answering it | `archon workflow attention label <run-id> --occurrence <id> --set k=v --json` |
| Resolve a gate with any declared decision | `archon workflow respond <run-id> <decision> [text]` |
| Answer an attention wait in its form | `archon workflow answer <run-id> --occurrence <id> [--choose <id>... \| --recommended] [--text <t>] [--as <name>]` |
| Read one item by its ref, as the list shows it | `archon workflow attention --ref <ref> --json` |
| Answer or withdraw an ask a completed run left (it has no `run`) | `archon workflow answer --ref <ref> [--choose <id>... \| --recommended] [--text <t>]`, `archon workflow withdraw --ref <ref>` (either also takes `--data-file <path\|->` with the JSON input) |
| Accept an attention wait's recommendation | `archon workflow respond <run-id> --recommended --occurrence <id> [--text <t>] [--as <name>] --json` |
| Approve (default vocabulary) | `archon workflow approve <run-id> [text]` |
| Reject (default vocabulary) | `archon workflow reject <run-id> "<reason>"` |
| End a stalled turn on a running run, keep the run | `archon workflow end-turn <run-id>` |
| Pause a running run before its next node (it keeps its slot and item) | `archon workflow pause <run-id>` |
| Stop a running run (its live owner first), or a queued one before it starts | `archon workflow cancel --run <run-id>` (or `--project <p> --item <key>`) |
| Mark paused/failed/orphaned run cancelled | `archon workflow abandon <run-id>` (or `--item <key>`) |
| Resume a failed, paused or killed `running` run from completed nodes | `archon workflow resume <run-id>` |
| End an item: nothing more happens on it | `archon workflow end --item <key> -- "<reason>"` |
| Put an item's queued starts ahead of ordinary ones | `archon workflow priority --item <key>` (`--clear` removes it) |
| Record a merge of an item's change that Archon did not see | `archon workflow merged --item <key> --change <ref> --at <ISO>` |
| Stop new runs starting on the install, a project or an item | `archon hold set [--project <p>] [--item <key>] --reason "<why>"`; `archon hold lift` starts what it kept |

`--item <key>` on `wait` and `abandon`, and `--project <p> --item <key>` on `cancel`,
refuse when several runs match; `--all-runs` (abandon) or `--all` (cancel) acts on all of
them. A cancel refusal exits 2 with `{ ok: false, refusal: { code, message } }`; branch on
`code`. The CLI reference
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
4. Answer detached, so the continuation does not run in your shell:

   ```bash
   archon workflow respond <run-id> <choice> "<reason>" --detach
   ```

5. Pass `--occurrence <id>` when you answer from an item you read earlier: the
   `occurrence` on its stream line, or `attention.occurrence` from `workflow wait
   --json`. If the run has moved to a different pause, the answer is refused and the
   error names the current occurrence, instead of landing on a question you never
   read.

## The approve/resume two-step

With `--json`, `approve`/`reject`/`respond` **record the decision and stop**:
this command does not execute the run (streaming output would corrupt the JSON).
The answered gate is a due continuation: a running `archon serve`, or
`archon workflow wake [--watch]`, continues it without anyone resuming by hand.
Container runs (including a container write-back gate) are the exception: the
hosts cannot continue them, so run `archon workflow resume <run-id>` yourself.
To record AND continue in this process:

```bash
archon workflow approve <run-id> "ship it"   # no --json: records + auto-resumes; background task!
```

A `wait: attention` pause (`attention.kind: "attention"`) is answered in the `form` it
reports, with one of the `options` ids it lists:

```bash
archon workflow answer <run-id> --occurrence <id> --text "done" --json            # message
archon workflow answer <run-id> --occurrence <id> --choose use-dev --json         # approval/select
archon workflow answer <run-id> --occurrence <id> --choose a --choose b --json    # multi_select
```

`approve`/`reject`/`respond <option>` are shorthand for the same answer.
`respond <run-id> --recommended --occurrence <id>` (or `answer --recommended`) chooses the
option the item recommends. Pass the `occurrence` of the item you read, so a run that
moved to another ask refuses instead of accepting a recommendation you never saw. Text
goes in `--text`. It is refused when the item has no recommendation, and it takes `--json`
but not `--detach`. `--as <name>` records the name you declare as the answerer, which is
how an agent's answers are told from a person's later. It is recorded on attention waits
only and refused at a gate. In the
`approval` form `reject` is an answer and does not cancel the run. Like a gate answer,
the answered wait is a due continuation. Answer only what the user actually decided; an
undeclared option is refused. A `legacy:` occurrence is a wait paused before answers
existed: it takes no answer, so `workflow resume` it once its action is done.

To work the whole queue instead of one run, `archon workflow attention --json` lists
every item that needs someone, each with its `kind`, `ref`, `form`, `options`,
`labels`, typed `project`, `item`, `priority` and its `run`: the paused run's `id`,
`occurrence` and pointers to its transcript and artifacts. Answer an item by its
`run.id` and `run.occurrence` exactly as above. An ask with no `run` was left by a
completed run, so nothing is paused on it: answer it with `answer --ref <ref>`, or
close it unanswered with `withdraw --ref <ref>`. A refusal exits `2` with
`{ ok: false, refusal: { code, ... } }`; branch on `code` (`takes_no_answer` carries the
item and what moves it, `not_permitted` means only the run's starter or an admin may act). Labels are the user's routing data:
`--label ci=other` selects one class, and `attention label` writes a classification
without answering. Archon never routes by them.

Only `attention` (a question) and `awaiting_response` (a gate) take an answer, and
their lines carry `needs: "answer"`. Every other kind is `needs: "look"`: read the item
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
per question. Each child is its own item, with its own `run.id` and `run.occurrence`,
and its `run.fanOut.parentRunId` names the parent. `attention <parent-run-id>` returns only the
first open child, so list the queue to find them all, and answer each child by its own
`run.id`. Answers can arrive in any order; the parent stays paused until every child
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
its `run.id` and `run.occurrence`. `resolved` means an item you were sent no longer needs
you, and `terminal` means a run failed or completed with `outcome: "failed"`; a failed outcome carries `reason`, the run's own short account of why, and `archon workflow get <run-id>` prints a `Reason:` line for either. The items already open come first, so a
restarted watch needs no cursor.

Read the watch unfiltered. In an agent shell do not pipe it through `grep`, `head` or
any other filter: the shell's `grep` may hold every line until the watch ends, so an ask
arrives late or never. If a JSON line is too long for your harness to show, drop `--json`:
the text form prints each ask as a short block with its labels, the question's first
line, the recommendation and its reason, what each option does, and the exact answer
commands with `--occurrence` (and the `--recommended` form when there is a
recommendation), so you can answer from the watch alone. `archon workflow attention
<run-id>` prints the whole question when you need it.

A program that keeps its own copy of the open set adds `--protocol`: the stream then
also writes `ready` after the open set, a `bookmark` heartbeat, and a line for every
run that ends or resumes, and `--after <cursor>` replays what came after a cursor. A
cursor names a feed event, not a line, and one event can emit two lines with the same
cursor. `--after` skips the whole event, so checkpoint on a `bookmark` line you
handled, or on the cursor before an event you handled only partly, and accept
duplicate lines on replay. Exit `4` means the `--after` cursor is not one this install
can read: start the watch again without `--after`.

Or deliberately in two steps:

```bash
archon workflow approve <run-id> "ship it" --json   # recorded, resumable: true
archon workflow resume <run-id>                     # executes; background task
```

To let the continuation own a background process, add `--detach` to
`approve`/`reject`/`respond`/`resume`. The parent validates the run and returns an
ack with `continues: true`; the detached child records the decision and continues
without `--json`. Detached `resume` acknowledges after engine acceptance clears the
old pause, so immediately follow it with `workflow wait`. A new pause is still
reported. If acceptance is unconfirmed after 60 seconds, inspect the run before
retrying; the child may still continue.

## Deprecated interactive-loop gates: comment or no comment is a decision

Read the gate state first:

```bash
archon workflow get <run-id> --json | jq .metadata.approval.completionSignaled
```

- `true` and you approve **without** a comment → accept & complete: the node
  finalizes from its already-computed output, no re-run.
- You approve **with** a comment → another full iteration runs using your text
  as feedback.
- Reject always needs a reason. Gates with authored `decisions:` expose it as
  `$gate.output.text`; only deprecated `approval.on_reject` prompts receive
  `$REJECTION_REASON`. At an attention wait, reject is an answer
  (`decision: reject`) and the run continues.

Choose deliberately after reading what the gate produced, not by reflex.

## Cancel vs abandon

- `cancel` stops a running run, or a queued one before it starts. When another process owns it, that process is
  stopped and its tree confirmed gone before `cancelled` is recorded. A run the
  cancelling server executes itself, and a `workflow:` sub-run with no owner of
  its own (it runs inside its root), is marked `cancelled` and stops at its
  executor's next status check. Otherwise it refuses and changes nothing when no
  owner answers. Use this to kill real work. Cancel still ends the run, and prints a
  warning (`cleanupWarnings` in `--json`), when a process outside the run's process
  group still holds a node's output, and on macOS and Linux when a host `bash:` or
  `script:` command started or completed, because it may have left background work
  running. The warning confirms neither a survivor nor cleanup, and Archon does not
  signal or name such a process. Find it with `lsof` on the run's checkout, check whose
  it is, and stop it before you reuse or remove the checkout.
- `abandon` is for paused or failed runs, or a "running" row whose owner is gone
  (crashed host). If an owner still answers on this host, it stops it first, like
  `cancel`. If none answers, it records `cancelled` and prints the host and pid the
  run recorded; when that host is another machine, check there before abandoning.
  It also removes the worktree the run created, uncommitted files included, and keeps
  the branch (a branch with no commits is deleted). Commit or copy anything you need from the worktree first. When stopping
  the owner produced one of cancel's warnings, abandon keeps the checkout for you to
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
- **`archon workflow end-turn <run-id>`** when the stalled work is done or useless and
  the rest of the run is worth keeping. It records a request; the live owner checks
  about every ten seconds and ends that turn if the same stall is still there. The
  attempt fails as `timeout`, and the node's retry policy decides what happens next.
  By default that is a fresh attempt, which can stall the same way. Exit `0` means the
  request was recorded, not acted on: follow with `workflow wait <run-id>`. It refuses
  a run that is not `running` or has nothing stalled.
- **`cancel`** when the whole run should stop.
- **`resume`** refuses a running run whose owner still answers, which a stalled run's
  does. Use it once the run has failed or paused, for example after an ended turn
  exhausts its retries.

A silent turn with no open tool or background work is a different case: its node's
`idle_timeout` fails it as before, with no request needed.

## Respond: gates beyond approve/reject

Some gates declare decisions beyond the default pair (`respond <run-id> <decision>
[text]`). Read the run's metadata to see which decisions its gates declare before
guessing one.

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
  gate metadata.
- Failed mid-flight → fix the cause if you can name it, then `resume <run-id>`
  (background task). Resume skips completed nodes.
- A "running" row with nothing alive → `workflow status --lost` lists runs whose
  recorded owner on this host does not answer, and attention shows them as
  `owner_lost`. Verify the process is truly gone, then `resume` or `abandon`.
- `archon workflow logs <run-id>` prints the run's transcript and `archon workflow
  artifacts <run-id>` lists its artifacts. `archon doctor` checks the installation itself.
