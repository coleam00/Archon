---
title: Operate runs
description: Watch runs, answer the ones that need you, resume or stop them, read what they produced, and hand classes of questions to your own handler workflows.
category: getting-started
area: workflows
audience: [user]
status: current
sidebar:
  order: 5
---

A run ends in one of three ways: it finishes, it fails, or it pauses because it needs something from outside. This page covers what you do with each: see what is running, answer the runs that wait for you, resume or stop a run, and read what a finished run left behind. The second half is the JSON contract for scripts and agents that work the queue for you.

Every `<run-id>` below accepts the short 8-character id that `workflow runs` prints, when you run the command from the project's directory.

## See what is running

```bash
archon workflow status                         # running and paused runs in this project
archon workflow status --all                   # the whole install
archon workflow runs                           # recent runs of every status
archon workflow runs --since 7d --failed       # what failed in the last seven days, and why
archon workflow runs --since 7d --outcome replan   # runs that completed with that named outcome
archon workflow get <run-id>                   # one run: status, nodes, outcome
archon workflow logs <run-id> --follow --format text
```

`get` reports two separate facts. The status (`running`, `paused`, `completed`, `failed`, `cancelled`) says how execution went. The outcome (`succeeded` or `failed`), when the workflow declares one, is the workflow's verdict on the work. A `completed` run with outcome `failed` ran to the end and judged the work unsuccessful.

`--since 7d --failed` lists both kinds of failure that ended in that time, whenever the run started, each with its reason. A workflow can also declare outcomes of its own, such as `approve` or `replan`. Archon cannot tell whether one of those is a failure, so the list counts those runs without judging them; ask for them by name with `--outcome`, which never matches the boolean `succeeded` or `failed`. `--status failed` reads the status only, so it leaves out the runs that completed with outcome `failed`. `--since` takes `40m`, `24h`, `7d`, `2w` or an ISO date or time.

To block until one run finishes or needs you, use `archon workflow wait <run-id>`. It is the partner of `archon workflow run ... --no-follow`: take the run id from the start and wait on it instead of polling `get`. It has no default timeout. It exits 0 when the run finishes or needs you, whatever the run's status; the status is on stdout.

To browse runs in a browser, start the console with `archon serve`.

## Find the runs that need you

```bash
archon workflow attention                      # this project
archon workflow attention --all                # the whole install
archon workflow attention --all --watch        # stay open and print each change
```

Each item names the run, its workflow, its project, how long it has waited, the question, and the exact command for each choice. The item's `kind` says what it needs:

| Kind | What it is | What to do |
|---|---|---|
| `ask` | A `wait: attention` node or an approval asked a question, or a completed run left an ask on its item | `answer --ref` in its form |
| `usage_limit` | A node hit a provider usage limit, or a rate limit that outlasted its retries; `provider` names whose, `credential` which credential ran out | Nothing: it retries at `resetAt` by itself. To end the wait sooner, set a default with usage left through the operation `switchWith` names (`credentialUse`); the run goes again at the next wake pass, on the new default, with no `resume`. When `credential` is the provider's own login (`source: 'native'`), store a named credential with usage left first (`archon ai key set` or `archon ai login`, with `--name`): a default names only a stored credential, and the item's text says so, as do `archon workflow get` and `archon workflow status` on the run. Raising the limit and running `resume` also works. A resumed run keeps the provider it started with |
| `stalled` | A node of a running run whose open tool calls or background work made no progress for `workflows.toolCallAttentionMs` (30 minutes by default) | It takes no answer. Stop the one process an open call names, so the node continues with its work; or end the turn with `archon workflow end-turn --run <run-id>`, which discards the turn's unfinished work; or keep waiting. Archon never ends the turn by itself |
| `unreadable` | A paused run Archon cannot describe or will not continue; `reason` says why | Inspect it, then resume or abandon it. For `removed_approval_gate` or `wait_without_pause_id`, an older version paused it at a pause shape 0.20 removed: nothing resumes, answers or fails it, and its text names only `archon workflow abandon --run <run-id>` |
| `stopping` | A run or sub-run someone cancelled, running or paused, until its executor has stopped it. Any question it had is withdrawn, and an answer to it is refused. It carries `stopRequested` (`at`, `by`) and asks nothing of anyone | Nothing: it closes when the executor records the run `cancelled`. If that process is gone the run is listed as `owner_lost` instead, still with `stopRequested`, and only `archon workflow abandon --run <run-id>` ends it |
| `owner_lost` | A run or sub-run that needs a process to move and whose own process this one can prove gone, on any [item](/reference/cli/#items) or none: a running run, a paused run asked to stop, a paused parent whose finished sub-runs should have continued it, a pending sub-run, or a pending start that was admitted but that no process runs. It still holds its item and its resource slot, so other starts can wait behind it | `archon workflow resume --run <run-id>` or `archon workflow abandon --run <run-id>`; for a run asked to stop (it carries `stopRequested`) or a pending sub-run, `abandon`; for a pending start, `archon trigger execute <request-id> --host <host-id>` (its `start`) or `abandon`. Archon never ends it by itself |
| `overdue_wait` | An item still [waiting for something outside Archon](/reference/workflow-language/#waits-what-an-item-waits-for-outside-archon) past its deadline; no run holds it | Look at why the event has not come. It still wakes the item when it does. `archon workflow withdraw --ref <ref>` withdraws the waits |
| `stopped` | An item whose last step failed; completed with an outcome that does not [end the item](/reference/workflow-language/#workflow-signature-inputs-returns-and-inputs), left no ask or wait and started no step on it; left asks or waits that all closed with no step after them; or was a top-level run that was cancelled or abandoned, so nothing moves it; or whose next start that run's end or settled asks caused was refused at its [start limit](/guides/workflow-triggers/#limit-how-often-a-stage-starts-on-an-item) or [before launch](/guides/workflow-triggers/#when-nothing-follows-a-run), or whose hand-off may be incomplete because a trigger file that may bind its end did not read (`handOffIncomplete`); or whose [restart](/reference/cli/#workflow-restart) was refused, which its `refused` names with binding `restart`; a refused start on its item that this stop does not record (one a fire, a schedule, a webhook, a label or a linked start made, or one an earlier step caused), whatever its reason, is shown on this entry, in `refusedStarts`, each with its reason and fix as a `refused_start` gives them, rather than as its own `refused_start`, so the item is one entry; no run holds it, nothing else on the item still moves it (an open ask or wait, a step start waiting to be prepared or queued, or another step pending, running or paused; a stop that names a refused start that still stands is the exception for a start waiting to be prepared, which does not hold it back, and a live or queued run of the refused stage's own workflow, one that observes the item included, holds that refusal), no [merge](/reference/cli/#item-merge-record) is recorded on it, the item is not waiting on an [open item it depends on](/guides/workflow-triggers/#when-nothing-follows-a-run), or on one with a step pending, running or paused (merged or not), unless its last step failed, and a completed or cancelled step with no refused start is not on an item with parts | Read the item (`archon workflow runs --item <key>`) and start the run it needs on it, or, when nothing more will happen on it, end it (`archon item end --project <p> --item <key> --reason <why> --as <name>`). For a stop at a used start limit, or one whose `refusedStarts` holds a start refused at its limit, an admin's `archon trigger retry --receipt <receipt-id> --binding <binding-id> --grant` starts that stage once more past the limit, counted as a granted start. When it is `restartable` (a failed run with a known outcome, or a stop whose restart was refused), its text gives `archon workflow restart --run <run-id>`. It takes no answer and cannot be withdrawn; any new step on the item (a run of a workflow that observes it does not count), or its end, closes it. A failed run whose outcome is [unknown](/reference/workflow-language/#a-failure-whose-outcome-is-unknown) is listed too, as a child run or with no item, and only its resume or abandon closes it |
| `run_failed` | A failed top-level run no stop shows: a run of a workflow that declares [`observes: true`](/reference/workflow-language/#workflow-fields), such as a review a label started, whose item did not stop and stands where its steps left it; a run on no item, such as a scheduled job or a run started by hand; or a run that failed at launch, before its first node, such as a stage after a merge whose read of the remote failed, on its item whatever the item's state except a `checkout_handoff` launch failure whose hand-off source run ended before the item's recorded merge. The database store only | Read why it failed, then clear it in one step: start it again with `archon workflow restart --run <run-id>` (for a run on a pull request's head, with a new event its binding matches), `archon workflow resume --run <run-id>`, or `archon workflow abandon --run <run-id>`. A run that failed with stop reason [`checkout_off_branch`](/guides/worktrees/#a-run-ends-on-its-own-branch) leads with the resume, after the fix its error names, and offers the restart second. A run that failed before its checkout was prepared, as a launch failure can, or with stop reason `source_unavailable`, whose workflow source could not be used, cannot be resumed: `resume` refuses it, and the entry does not offer it. While a restart of the run waits, the entry names it with its withdrawal, in place of the restart and resume. It takes no answer |
| `refused_start` | While no `stopped` entry of its item is listed (one that is shows it in `refusedStarts` instead), a start no run caused (a fire, a schedule, a webhook or a label), or whose causing run was deleted or is no longer its item's newest step (a healthy binding of the same end moved the item on), or whose binding itself cannot start (`binding`: the `file` that made the start, `reason` and `fix`), or a linked start counted under a limit on its own item, or an `archon workflow restart` its run's stop does not show (`restartOf` names the run: one on an item listed as `run_failed`, or one a later step moved past; a refused restart of a run on no item is not listed; `archon trigger inspect <receipt-id>` shows it, and so does the restart's own response unless it had answered that the restart waits), that was refused, at its [start limit](/guides/workflow-triggers/#limit-how-often-a-stage-starts-on-an-item) or in preparation, and that no work on its item has answered since: no step it did not see has started there, and no run it saw was resumed; left out while work on its item is active or waiting (a live step, a queued start, an open ask or wait, a live or queued run of its own workflow, one that observes the item included, or an item it depends on that is open or has a step pending, running or paused, merged or not), but not for a start still waiting to be prepared or being prepared, and while an [end](/reference/cli/#item-end) holds on its item; a start a binding made that names no item (a schedule or fire whose start maps no item key, such as `item_missing`) has no `item` and `itemKey` null, and is listed once per binding, in its binding's project, as that binding's newest start while it is refused, until the binding next starts from any event or tick, a retry included (refused again, that start takes its place), or until it is withdrawn; removing the binding does not clear it; a refused `archon workflow run` with no item is listed by itself, each one, when its caller had been answered before the refusal (the start waited under a hold or for its host, or was queued), until it is retried or withdrawn; one refused while its caller waited for the answer, or while `archon workflow run` still followed it, is not listed, since that command printed the reason and the retry; nor is a refused restart with no item, or an event its source rejected with no item (`rejected_by_source`), which is no start of its binding: a later event does not answer it, so only `archon trigger list` shows it, and it does not take the place of the binding's listed refusal; a run's stop names each refused start on its item by that refusal's standing, and is left out only when none still stops the item; the database store only | Fix what the `reason` or `binding` names; for one on no item, retry it when `retryable` (below), or let its binding start again, which does not clear an `archon workflow run`: retry that. When nobody wants that start any more, withdraw it: `archon trigger withdraw --request <receipt-id> --binding <binding-id>`, which its text gives, takes the entry off the list and starts nothing. A start that stops an item is not withdrawn (`stops_item`): retry it, or end the item. For one on an item, start a step on the item (a run of a workflow that observes it does not count, nor does a sibling start of the same end), or let the binding start one again, or, when nothing more will happen on the item, [end it](/reference/cli/#item-end); `retryable` is true when `archon trigger retry --receipt <receipt-id>` can start it again, because the refusal recorded the start it would have made, whatever its source, and its text then gives that command, which starts it again once the cause is fixed. Only an event rejected before its start was recorded (`rejected_by_source`), by its source while mapping it or while its wake was resolved (a `launch.cwd` in no registered project, or an open wait on more than one item), records none. Its text shows the reason (`problem`), and `route` names how its source brings the event back: `redeliver` with a `deliveryId` for a GitHub delivery, `resend` with a `messageId` for a Standard Webhooks message, `readd_label` with a `label` for an observed label add. The text says the retry does not apply and names that route: fix what the reason names, then redeliver the delivery, resend the message or remove the label and add it again; the entry clears when the binding starts it from that event, never by a fire. A start refused at its start limit is refused there again by a plain retry, so its text gives the admin's `archon trigger retry --receipt <receipt-id> --binding <binding-id> --grant` instead, which starts it once more past the limit. For a refused restart it gives `archon workflow restart --run <run-id>` instead. `archon trigger inspect <receipt-id>` shows the refusal |
| `preparation_lost` | A binding start still `preparing` whose preparing process ran on this host and no longer exists, so nothing prepares it again; the database store only. When the binding's stored row does not read, `start.unread` says why and names the row to repair; no drain prepares it until then. One that no longer names its project is shown in every project's list | `archon trigger recover-preparation --receipt <receipt-id> --binding <binding-id> --owner <owner-id> --yes`, then `archon trigger drain --host <host-id>`. Archon never resets it by itself |
| `unreadable_start` | A queued start whose stored launch does not read. Admission keeps queue order, so every start queued behind it on its resource and host waits; it carries `start` (`requestId`, `resource`, `hostId`, `behind`) and its item when that reads. Every drain of its host fails while it is queued, so once one has, it carries `drainFailed` (`cause`, `failedAt`), the host's recorded failure, and stands for that host's `drain_failed`. Shown in every project's list | `archon trigger withdraw --request <request-id>`, then `archon trigger drain --host <host-id>` admits the starts behind it |
| `undrained_start` | A queued start on a host this install does not drain (not [its trigger host](/guides/workflow-triggers/#the-installs-trigger-host), an adopted ID or a host in `fileHostIds`, which its trigger files and the bindings of its observing event sources name), so nothing here admits it. It carries `start` (`requestId`, `resource`, `hostId`, `blockerRunId`, the run it was queued behind when a run held it) and its item when that reads. On a shared database it may be another machine's | `archon trigger drain --host <host-id>` admits it in queue order once its slot is free, or `archon trigger withdraw --request <request-id>` withdraws it. Archon never marks it failed |
| `drain_failed` | A host that could not start work waiting on it: a fault stopped the preparation of a start there, by a drain or by the command that made the start, or the host's last drain failed while starts still wait on it, whatever ran the drain: a run end, a wake pass, the server, `trigger drain` or an operation, or a run end on a replaced engine that could not start the installed engine's drain. One item per host, shown in every project's list. A start the drain refused is no failure of its host, and no later drain starts it: see `refused_start`. Its starts wait for the next drain or wake pass. It carries `host` (`hostId`, `cause` and `failedAt`, when the host started failing, both null when no drain failure is this item's to report and only its starts say why), `starts` (each a binding start not yet prepared, `kind: "trigger"` with `receiptId`, `bindingId`, `workflow`, which is null for a binding that does not read, and `reason`, the fault that stopped its last preparation or null, a queued request, `kind: "queued"` with `requestId` and `resource`, or a file-store receipt document that does not read, `kind: "damaged_receipt"` with `document`, its path under the store directory) and `drainWith`, the drain to run once the cause is fixed. It closes once a drain of the host does not fail (a pass the install hold keeps included, since the hold then explains the wait) and gets past each `reason`, or nothing waits on it | Fix what `cause` or a start's `reason` names, then `archon trigger drain --host <host-id>` drains it again. A failure that fails every drain until something is acted on names that action in `cause`, such as a start binding that does not read, which names its receipt, its binding and the parse error. That binding stays in `starts` and keeps the item open until it is repaired or removed, while the host's other starts are still prepared. A file-store receipt document whose own fields or binding ids do not read names the file to repair or remove, and fails every host's drain. It names no binding, so it is listed in `starts` as `damaged_receipt` with its `document` path, on every host whose drain it fails, and keeps that host's item open until the file is repaired or removed and a drain passes. The failed drain of a host with a queued start whose launch does not read is listed as that `unreadable_start` instead. Archon never marks its starts failed or withdrawn |
| `usage_limited_start` | A queued binding start that a provider's [usage limit](/guides/workflow-triggers/#starts-on-a-provider-waiting-for-a-usage-limit) holds: it has no run, worktree or branch yet. It carries `start` (`requestId`, `resource`, `hostId`, `workflow`), `provider`, `credential` and `switchWith` as a `usage_limit` item does, `resetAt` and `heldBy`, the paused run that waits for the limit, and its item when that reads. It is listed in its item's project, or for a start on no item in the project its launch runs in. It is not listed while the [install hold](/reference/cli/#hold) is set, since that is what holds the start then | Nothing: the first drain after `resetAt`, after the paused run leaves its wait, or after a switch of default means the start would spend another credential, decides it again in queue order; it starts then unless something else holds it, such as a full resource or its checkout. `archon trigger inspect <request-id>` shows it; `archon trigger withdraw --request <request-id>` drops it. It takes no answer |
| `no_waker` | Work that waits for a waker while none runs: due continuations, event and clock rules nothing runs and starts nothing drains. One item for the whole install, shown in every project's list; no run holds it | Start a waker: `archon workflow wake schedule install`, or, on the database store, `archon serve` (not named by a server started with `--no-wake`). When the job is installed, `archon workflow wake schedule status` says why it does not pass. It takes no answer, and closes once a waker passes |
| `unread_trigger_files` | The install's trigger files with `on` or `clock` that do not read (not JSON, an invalid `on` or `clock`, or two of one form sharing a `sourceInstanceId`), each with why and the command that fixes it: one item for the whole install, shown in every project's list. Each file starts nothing and stops nothing else; a run whose end it may bind records on its `stopped` item that its hand-off may be incomplete (`handOffIncomplete`) | The `fix` each file names, usually `archon trigger remove <binding-id>` or, for a pack's file, `archon pack bindings <pack> --repo <repo> --apply`; then start any missing stage by hand. `archon trigger check` lists the same files. It takes no answer, and closes once each file reads or is removed |
| `overdue_clock` | [Clock times](/guides/workflow-triggers/#start-at-a-clock-time) that passed more than five minutes ago and have no start: one item for the whole install, shown in every project's list, with each rule's `bindingId`, `file`, `workflow`, `hostId`, `scheduledFor` and `timeZone` | While nothing that starts them runs (`watched` is false), one of the `startWith` commands: `archon workflow wake schedule install`, or `archon serve` on the database store. The last time of each rule then starts, late. While a watcher runs, `archon trigger check` says why a rule cannot start. It takes no answer, and closes once each time has a start, or its file is changed or removed |
| `event_sources` | The install's [event sources and bindings](/guides/workflow-triggers/#change-event-sources-and-bindings) that do not load, each with the field at fault, and an old sources file the install still names: one item for the whole install, shown in every project's list. Every other binding runs, and a watcher that had loaded an earlier version of the file keeps running that one | The `fix` each file names: edit the file, `archon event remove <binding-id>`, or `archon event move` for the old sources file. `archon event list` shows every binding. It takes no answer, and closes once each file loads or is removed |
| `container_leaked` | A managed container that an ended [container run](/guides/container-isolation/) left behind, because removing it still failed after the engine's retries: the run (`leakedBy`), the container, and the Docker error. The run keeps its own status | `archon workflow release-container --run <run-id>` retries the removal. It takes no answer, and closes once the container is removed, by that or by `archon isolation cleanup` |

A `usage_limit` wait retries from the node that hit the limit, at the provider's reset time or a 5 to 15 minute backoff, and pauses again if the limit is still there. With `workflows.autoResumeOnQuotaReset: false`, or for a container run, the run fails instead of waiting. The text list shows one entry per limit, a provider and the credential that ran out, naming each run it holds with its node, its retry time and its `resume` and `abandon` commands; a wait whose provider is not recorded, such as one on a composed fan-out node, is its own entry. `--json` keeps one item per run.

A `stalled` item carries `run.node`, `provider`, `quietSince` (the last progress seen on the listed calls), `calls` (each open call's `toolCallId`, `name`, `title` when the provider gave one, such as the shell command, `startedAt` and `lastProgressAt`) and, as `pausedAt`, when the stall was raised; the run itself is not paused. A run has one item per stalled provider stream, so parallel nodes that stall are separate items, and a sub-run's stall is listed under the sub-run. `end-turn` takes the run, so it ends every stalled turn of that run. The item closes when its calls progress or finish, or when the run stops running. A run whose own owner is provably gone has no `stalled` item in the list, and `--watch` closes the item once it reports the run's `owner_lost`. A parent's or a sibling's lost owner does not hide a stall, because sub-runs can run in processes of their own.

An `overdue_wait` item carries `waitingIn` (the completed run that left the waits and its workflow), `waits` (each wait's `event` and `about`), `deadline` and, as `pausedAt`, when the waits opened. Its ref is `wait:<run-id>`.

A `stopped` item carries `stoppedIn` (the run that stopped it, its workflow and the `outcome` it ended in, null for a run that declares none or failed), `summary` (the run's declared [`returns.summary`](/reference/workflow-language/#workflow-signature-inputs-returns-and-inputs), or null) and, as `pausedAt`, when that run ended. An item stopped by a refused start also carries `limit`: the limit's `name`, `starts`, `granted` and `used`, and the `bindingId`, `workflow` and `receiptId` of the refused start (no `receiptId` on a stop recorded before this was added); its text names them and what allows one more start: an answer to an asks-settled binding that grants the limit, or an admin's [`archon trigger retry --receipt <receipt-id> --binding <binding-id> --grant`](/reference/cli/#trigger) (a stop without a `receiptId` offers a start of that workflow by hand instead). An item stopped by starts refused before launch carries `refused`, beside any `limit`: one entry per refused binding, each with the `receiptId` and `bindingId` of the refused start, its `workflow`, the `reason` (`checkout_refused`, `inputs_unmapped`, `link_refused`, `no_default_provider`, `no_provider_installed`, `container_unavailable`, `file_setting_missing`, `run_as_user_failed`, `run_configuration_failed` or `launch_preparation_failed`) and `refusedAt`, and for `file_setting_missing` a `fileSetting` with the `setting`, the `path` checked and the value's `origin` (`supplied`, `project`, `workflow_default` or `pack_default`), and `settingsFile`, the settings file and the commit or checkout it was read from, when the start read the base branch, `route`, `{ kind: "wake" }` for a wake refused while it carried the waiting run's inputs or checkout, and `retryable`, true when the refusal recorded the start a retry makes (absent on a stop an older Archon recorded, which is read by its `reason`); the latest `refusedAt` is then its `pausedAt`. Its text says what to do and gives, for each retryable one, [`archon trigger retry --receipt <receipt-id> --binding <binding-id>`](/reference/cli/#trigger), which starts it again from its recorded start once the cause is fixed, while its trigger file is unchanged since the refusal, and `archon trigger inspect <receipt-id>`. A start that recorded none has text that says the retry does not apply and names what works instead: for one refused while its inputs were mapped (`inputs_unmapped`), start the stage by hand or let its cause happen again; for one refused after its start was recorded whose start is not kept (`retryable` false), it says so and names the same; for a wake refused while it carried the waiting run's inputs or checkout (`route` `{ kind: "wake" }`), start the stage by hand, since its wait has closed. Only the database store records either. A stop with a `limit`, `refused` or `handOffIncomplete` also carries `cause`: why it needs someone, in one clause that does not name its run, for a surface that names the run its own way, such as the console's board; match on the typed fields, never on this text. An item whose last run is a failed top-level run carries `failed`: its `error`, as `archon workflow get` gives it, or null; its text gives `archon workflow restart --run <run-id>` to start it again from its record. A run that failed with stop reason [`checkout_off_branch`](/guides/worktrees/#a-run-ends-on-its-own-branch), whose record a resume accepts, also carries `failed.resumeAfterFix: true`: its error says to put the work back on its branch and resume, so its text leads with `archon workflow resume --run <run-id>`, which continues in its worktree with its completed nodes, and offers the restart second. A run that failed with stop reason [`outcome_unknown`](/reference/workflow-language/#a-failure-whose-outcome-is-unknown) also carries `failed.outcomeUnknown`, the step paths of the nodes whose outcome is unknown (a composed instance's step such as `fan__b__write`). When a node's stored record cannot be read, `failed.error` says so and that resuming runs the node again. Such a run is listed also as a child run or with no item (it then carries no `item`); its text gives `archon workflow resume --run <run-id>` and `archon workflow abandon --run <run-id>` instead of the restart, and only resuming or abandoning it closes it. An item whose last step was a top-level run that was cancelled or abandoned carries `cancelled: true`; a cancel ends the run and decides nothing about the item, and its text says the run was cancelled. A run whose asks or waits all closed with no step after them stops its item with a null `summary`. Otherwise, a failed run with a scheduled resume and a child run do not stop an item; a wake pass drops the scheduled resume of a run whose worktree is gone (see [`workflow wake`](/reference/cli/#workflow-wake)), and that run then stops its item. Its ref is `stopped:<run-id>`. Except for an unknown-outcome run, it stays listed while that run is the item's last step: any step started on the item after it, whatever its status, closes it (a run of a workflow that declares [`observes: true`](/reference/workflow-language/#workflow-fields) is not a step and does not), and so does an [end](/reference/cli/#item-end) recorded while it is the last. An item with a [merge recorded](/reference/cli/#item-merge-record) is done and is not listed as stopped, whether its last run came before the merge or after it; a merge row that cannot be read does not hide the stop. Its text gives `archon workflow runs --item-of <run-id>` to read the item, `archon workflow run --workflow <workflow> --project <project> --item <key>` to start the next stage, and `archon item end --project <project-key> --item <key> --reason <why> --as <name>` to end the item, all from any directory.

A `run_failed` item carries `failedIn` (the failed run and its workflow), `failed` (its `error`, or null; for a run that start refused in preflight, such as for a credential, an effort its model does not offer, an item's landing branch that is missing from the remote, cannot be read, is unclear from the item's records, or cannot be used by a run that works in place, or a base branch that changed while the start waited, the refusal's own message; for any other run that failed at launch, whose error can carry setup output and local paths, `launch failed before the first node`, while `workflow get` keeps the full error), as a `stopped` item carries it, `item` when the run was on one, as `pausedAt`, when the run ended, and `restart`: `record` when `archon workflow restart --run <run-id>` starts it again, or `binding` for a run started on a pull request's head (`checkout: pr-head`), which that restart refuses because it cannot read the head again; a new event its binding matches starts such a run again; and `resumable`, false for a run that failed before its checkout was prepared, that failed with stop reason `source_unavailable`, or whose files retention retired, all of which `archon workflow resume` refuses. `openRestart` is set while a restart of the run waits or its run has not ended: `{ receiptId, status, runId, withdrawCommand? }`, where `status` is `pending` (its host has not prepared it, and `runId` is null), `queued` (`runId` is the id its run will have) or `admitted`, and `withdrawCommand` is the command that drops the restart, absent once it is `admitted`. The entry stays listed while the restart waits, and its text then names that restart and how to withdraw it, in place of a restart or resume. Abandoning the failed run clears the entry and leaves that restart to run; only withdrawing the restart drops it. The entry's text offers only what these allow, and `abandon`. A run that carries `failed.resumeAfterFix` leads with the resume, as on a `stopped` item, and offers the restart second. Its ref is `run-failed:<run-id>`. A later run of the same workflow, whatever its status, closes it: on the same item, or for a run on no item, a top-level run on no item in the same project. Resuming or abandoning the failed run closes it too, and for a run on an item so does the item's end or merge, except for a run that failed at launch, which stays listed until a later run of its workflow on the item, its resume or its abandon (unless it carries a `checkout_handoff` whose source run ended before the item's recorded merge, which leaves attention once that merge is recorded); a step on the item, or a run of another workflow, does not. A step that failed at launch is listed here and not as `stopped`, and its item stands where its earlier steps left it. It is listed however the run was started, by hand too. A failed run with a scheduled resume is not listed, one whose outcome is unknown is listed as `stopped`, and a run that failed before Archon recorded this is never listed, but for a run that failed at launch, which is read from its stop reason. Chat platforms get no notice of it.

An `owner_lost` item carries `observedStatus`, the run's stored status (`running`, `paused` or `pending`), which is unchanged, and `item` when the run, or the parent it is a sub-run of, is on one. The list, the read of one run and `--watch` name the same run: the one whose own process is gone. There are two exceptions. `--watch` does not report a pending start that no process runs. And a read of a paused fan-out parent returns the first of its sub-runs that needs something, which can be a stalled one while the list also names a later one whose process is gone. A parent paused on an unfinished sub-run is not listed for that sub-run's lost process, because resuming the parent only pauses it again; resume the sub-run, and its process continues the parent when it ends; a pending sub-run cannot be resumed, only abandoned. When you abandon the sub-run instead, the parent is listed once no other sub-run it waits on is unfinished and no live process can continue it; resume or abandon it then. A parent and a sub-run that were both running in a process that is gone are two items: resume the sub-run first, then the parent, or abandon the parent, which ends both. A parent's live process counts for a sub-run only when that process executes the sub-run. A pending start also carries `start`: the `requestId` and `hostId` to run it with. The list observes owners on this host only, so a run owned on another host or user is not listed, and neither is a pending start whose executor it cannot rule out (no hand-off recorded yet, or a process still holds the recorded pid); `archon workflow runs --item <key>` shows those as `unknown`. Each read observes at most 8 owners at once and gives each 5 seconds; an observation that takes longer reads as `unknown`, so a slow owner on a busy machine is never listed as gone.

Every operator surface lists a `no_waker` item: `archon workflow attention` (text and `--json`), `--wait`, `/api/runs/attention` and the Console, the item read by ref, and chat's `attentionFeed` and `attentionGet` tools. `--watch` and its stream do not. A `no_waker` item carries `continuations` (each `runId`, `workflow` and `project`: every run a [`workflow wake`](/reference/cli/#workflow-wake) pass would take, in its order; one pass takes 25 of them), `rules` (each `sourceInstanceId`, `bindingId` and `file`: every [event binding](/reference/cli/#event) of a source with `observe` that has no fault, and every [clock rule](/guides/workflow-triggers/#start-at-a-clock-time) that reads), `starts` (the starts waiting on the hosts this install drains, at most 100 binding starts of each host), at least one of the three not empty, `lastPass` (when the stopped watch or server last recorded a pass, or null when no watch or server record exists) and `wakeWith` (the commands that start a waker, the same list an answer on the same surface names; `archon serve` only on the database store, since a server refuses `store: files`, and never from a server started with `--no-wake`, which is the install's server and wakes no runs). Its ref is `no-waker`. Due continuations are timed and event waits past their time, answered gates and attention waits, runs released for their source, and scheduled quota resumes. `rules` and `starts` are empty while a process that watches events runs, since it runs the rules and drains the starts: a server started with `--no-wake` does both, and only due continuations open the item beside it. `starts` is also empty while a run is running or about to start, since its end drains those hosts. It holds only what a drain would start now: a start that waits for a hold, a usage limit, the run limit or an unfinished run, such as one paused on a question, is left out, and so are those `drain_failed` lists: the ones on a host whose last drain failed, and one with a `reason`. A rule of a source without `observe` is not listed: only a webhook delivery to a server starts it. Each waker records its passes under `ARCHON_HOME/schedules/`: the installed job's watch in `<job id>.last-pass.json`, a watch no job started and `archon serve`'s continuation scheduler in `waker-watch.last-pass.json` (a server started with `--no-wake` is not a waker and writes no record), and a one-shot `archon workflow wake` that you or a cron runs in `waker-once.last-pass.json` (the pass a followed `archon workflow run` starts for its own waiting run writes no record). The item is listed only on proof that no waker can pass: the store is SQLite or the file store, no installed job's record exists, no one-shot record exists, and the watch/serve record is either missing or names this host, is more than two wake passes old, and its process is gone. Anything else keeps it away: a record that cannot be read, a watch/serve record from another host or from an older Archon that does not record its host, a process that may still run, or PostgreSQL, where another home may wake the shared database. A one-shot record of any age keeps it away, because a cron may run it again and nothing here knows when. Once nobody runs one-shot wakes, delete `ARCHON_HOME/schedules/waker-once.last-pass.json` and the item shows again when no waker passes.

An `unreadable` item carries `reason` and `detail`. A container paused with reason `source_release_not_continued` could not read its frozen source on this host. Resume it by hand on a host that can. A paused run with reason `continuation_given_up` is one a continuation host stopped resuming after three failed reads of its frozen source; the host records that on the run (`continuation_given_up` in its metadata), so it shows after the host restarts too, and only while the run is still at the continuation the host gave up on. Resume it on a host that can read the source, or abandon it. A paused run whose worktree is gone is listed with the same reason, whatever host reads it and whatever its continuation: a wake pass recorded it with `reason: "checkout_gone"`, and no pass takes the run again once every waker on the install is upgraded to a version that reads the record. Abandon it and start it again from its record with `archon workflow restart --run <run-id>`; for a `workflow:` sub-run, do both with the top run of its tree instead, since resuming a parent does not continue such a sub-run. Either reason makes the run's item stand `stopped`.

## Answer a run

Every pause is answered by its ref, `<run-id>:<occurrence>`, which `archon workflow attention <run-id>` prints with one command per choice. Copy the command the item prints, or write it yourself:

```bash
archon workflow answer --ref <ref> --choose <choice> --text "why"   # any declared choice
archon workflow answer --ref <ref> --recommended --text "why"       # the choice the item recommends
archon workflow answer --ref <ref> --choose approve --text "Looks good"   # an approval wait

archon workflow answer --ref <ref> --choose use-dev
archon workflow answer --ref <ref> --text "Rotated the key"         # a message wait
```

`--choose` names a declared option, repeated for a `multi_select` and left out for a `message`. `--text` records free text with the answer. An undeclared choice is refused and the run stays paused. A `select` wait declared with [`other: true`](/reference/workflow-language/#attention-waits) also offers `other`, which needs text: `archon workflow answer --ref <ref> --choose other --text "what to do instead"`.

`--recommended` answers an attention wait with the option its recommendation names, in place of `--choose`. The ref names the pause you read, so a run which has moved to another question refuses instead of accepting a recommendation you never saw. Text stays optional and goes in `--text`. It is the same answer as naming that option, so it is validated the same way. It is refused when the wait has no recommendation, and when its form is `message` or `multi_select`, which take none.

`--as <name>` records who is answering: `archon workflow answer --ref <ref> --recommended --as triage-agent`. The name is whatever the answerer declares, up to 64 characters. Archon does not check it, and nothing is allowed or refused because of it. It tells an agent's answers from a person's when you read the record later. An attention wait's answer stores it as `answeredBy: { "declared": "<name>" }`. `declared` is the operator's name: the name of the [operator token](/reference/api/#operator-tokens) the request carried; otherwise the `--as` name, or the install operator's name (`ARCHON_USER_ID`, else `$USER`, else `operator`). That holds on every surface, including HTTP without a token. Beside it, `answeredByProof` says how the name was established: `token` when an operator token named it, `declared` when `--as` or the install operator did and nothing checked it, and absent or null when the record does not say (an answer recorded before Archon kept it, or a user's). An answer through a chat platform or the signed-in web console stores `{ "userId": "<id>" }` instead: the Archon user that Archon itself resolved the caller to. Every recorded act names its author the same way, as `by` with `byProof` beside it, and the text output prints it as `operator <name> (token)` or `operator <name> (declared)`. Authorization reads none of these. An answer given from inside a workflow node also records that run and node on its `wait_answered` event, as `fromRun: { "runId", "nodePath" }`. No flag or request field sets it and `--as` does not replace it: Archon reads it from the run identity it put in the node's environment. A node process can change its own environment and Archon does not verify the value, so it is attribution, not proof: do not let an approval or a permission rule depend on it.

The ref pins the answer to one pause. If the run has moved on to a different pause, the answer is refused and the refusal names the ref of what the run asks now. A second answer to the same pause is refused too, so two answerers never both win.

An answer records the decision and returns; it does not continue the run in your terminal. A running continuation host (`archon serve` without `--no-wake`, or `archon workflow wake --watch`) on the same database continues it. The answer says whether one runs: `continuation.kind` in `--json` is `scheduled` when one does, `not_scheduled` when none does and `waker_unknown` when that cannot be known ([the kinds](/reference/cli/#answering-by-ref)). Without one, run `archon workflow resume --run <run-id>`. A container run always needs `archon workflow resume --run <run-id>`, and the answer's output names that command.

## Resume, restart, cancel or abandon a run

```bash
archon workflow resume --run <run-id> # rerun a failed or paused run, skipping completed nodes
archon workflow restart --run <run-id> # start a stopped run again from its record, as a new run
archon workflow end-turn --run <run-id> # end a running run's stalled turn
archon workflow cancel --run <run-id> # stop a running run, or a `pending` one before it starts
archon trigger withdraw --request <request-id> # drop a start that is still queued, which has no run yet
archon workflow abandon --run <run-id>      # give up on a run for good
```

`resume` hands the run to a background process and returns once that process has claimed it. Follow the run with `archon workflow logs <run-id> --follow` or `archon workflow wait <run-id>`. A refused resume exits `2` and says why; its `final` field says whether resuming again can work without something else changing the run first. See [`workflow resume`](/reference/cli/#workflow-resume).

Pick the command by what is wrong:

- **A turn is stuck, but the run should go on.** When `workflow attention` lists a `stalled` item, or `workflow wait` or `status` reports `stalled_tool_calls`, a tool or reported background work has made no progress. When the provider can take one and stall messages are on (`workflows.stallMessageLimit` above `0`, the default), the engine sends the agent a message in its session, up to that many times, shown under the run in `status`; an agent that picks up again needs nothing from you. `end-turn` records a request to end that turn. Only the run's live owner acts on it: it ends the turn if the same stall is still active, the node fails as `timeout`, and the node's retry policy decides whether to try again. The command itself stops nothing, and it refuses a run that is not `running`.
- **The run should stop, or a `pending` run should never start.** Use `cancel`.
- **A start still `queued` for its resource should never run.** It has no run yet, so `cancel` refuses it. Withdraw it with `archon trigger withdraw --request <request-id>`. The request id is the `runId` that `workflow run --no-follow --json` prints for it.
- **The run failed or paused.** Use `resume` to continue it.
- **The run cannot continue, or was cancelled.** Use `restart` to start it again from its record: the same workflow, message, inputs and item, in a new run recorded as replacing it. It starts in the background, like `resume`.

`cancel` works on a run that has not ended. A `pending` run that no process on this machine is starting, or one waiting for its turn, such as for a checkout another run holds, is recorded `cancelled`, so it never starts; one a process is still preparing is refused. Cancel cannot see a starter on another machine that shares the database, so do not cancel a pending run there (see the [cancel reference](/reference/cli/#workflow-cancel)). For any other run, cancel stops the process that executes it, confirms it stopped, and then records `cancelled`; a process that must stay, such as a server, is asked to stop the run instead. When no owner answers, as for most paused runs, it refuses and changes nothing, because a database update cannot prove the work on the host stopped. `archon workflow run` executes its run in a detached background process, so `cancel` stops it from any shell; Ctrl-C in its terminal only stops following and leaves the run running.

`abandon` is for a paused or failed run, or one whose owner is gone. It stops a detached owner on this host first (for a run a server still executes it refuses and names `cancel`), records `cancelled`, and attempts to remove the worktree Archon created for the run. When removal proceeds, it is forced: uncommitted and untracked files in that worktree are deleted. A sub-run whose execution owner cannot be accounted for retains its checkout; cancellation still succeeds, and the cleanup warning names the command that removes the checkout once the execution around the sub-run has ended. See the [abandon reference](/reference/cli/#removing-a-checkout-abandon-kept) for each reason a checkout is kept. A branch with commits of its own stays, so committed work is recoverable. A branch Archon generated for the run that is still at the commit it was cut from is deleted with the worktree. Archon never decides a run is dead from its age. A cancelled run cannot be resumed. Abandoning a run does not stop a restart of it that waits or runs: abandon names that restart, and how to withdraw it while it waits. For any other top-level run, abandon prints `archon workflow restart --run <run-id>`, which starts it again from its record (same workflow, message, inputs and item) without its completed nodes; see the [restart reference](/reference/cli/#workflow-restart). A `workflow:` sub-run gets no such command; recover it through its parent run. Neither does a run started on a pull request's head (`checkout: pr-head`), which `workflow restart` refuses: a new event its binding matches starts it again.

The [CLI reference](/reference/cli/#workflow-cancel) covers sub-run trees, containers and the Windows job rules.

## Read what a run produced

```bash
archon workflow get <run-id>                          # status, outcome, per-node summary with --verbose
archon workflow artifacts <run-id>                    # list the files in $ARTIFACTS_DIR
archon workflow artifacts <run-id> review/report.md   # print one
archon workflow logs <run-id> --format text           # the transcript, readable
```

Stages hand each other files in `$ARTIFACTS_DIR`, so the artifacts are usually where the answer is: a report, a plan, a review. They live under `~/.archon/workspaces/<project>/artifacts/runs/<run-id>/`. The transcript is JSONL with every node, tool call and subprocess output. Treat it as sensitive: it holds prompts and command output.

## Hand a class of questions to a workflow

Archon routes nothing: every answerer sees every item. Labels are how your own handler workflows find the items they own. A `wait: attention` node can label its pause, with values that may reference earlier nodes:

```yaml
  - id: ask
    depends_on: [classify]
    wait:
      attention: "$classify.output.summary"
      form: select
      options: [{ id: retry }, { id: stop }]
      labels:
        ci: "$classify.output.cause"     # e.g. "pr" or "other"
        area: delivery
```

Labels are a flat map from string to string. A key is one token with no `=` or whitespace. Only attention waits carry labels. To see which classes recur often enough to deserve a handler, count them:

```bash
archon workflow attention --json --all --count-by label:ci
archon workflow attention --json --all --count-by label:ci --since 30d
```

The first counts the items open now. With `--since` the count covers every attention wait opened in the window, whether it has been answered or is still open, by the labels each wait opened with.

A `--since` count also says how the recommendations fared. Each group carries `recommendations: { asked, answered, followed }`: how many of its waits opened with a recommendation, how many of those were answered, and how many of those answers chose the recommended option. A class where `followed` stays close to `answered` is one an agent could answer. `--count-by answerer --since 30d` groups the same waits by who answered them. Both read events only: each wait's `wait_started` event records its form, the option ids it offered and the recommended option with its confidence, never the message or the reason, and its `wait_answered` event records the answer. A wait opened by an Archon version that did not record these counts as carrying no recommendation.

This handler answers delivery runs whose CI went red for a reason outside the change, labelled `ci=other`. Start it from a [schedule](/guides/workflow-triggers/) so it polls the queue.

```yaml
name: ci-other-handler
description: Retry or stop delivery runs paused on CI failures the change did not cause
nodes:
  - id: queue
    bash: archon workflow attention --json --all --label ci=other
  - id: decide
    depends_on: [queue]
    prompt: |
      Each item in this queue is a delivery run paused because CI failed for a reason
      outside the change. For every item, read its transcript (run.context.transcript) and
      decide whether retrying can succeed. Answer with the item's ref as ref.

      $queue.output
    output_format:
      type: object
      properties:
        answers:
          type: array
          items:
            type: object
            properties:
              ref: { type: string }
              option: { type: string, enum: [retry, stop] }
            required: [ref, option]
      required: [answers]
  - id: answer
    depends_on: [decide]
    bash: |
      answers=$decide.output.answers
      items=$(printf '%s' "$answers" | jq -c '.[]') || exit 1
      if [ -z "$items" ]; then
        exit 0
      fi
      failed=0
      while read -r item; do
        if ! result=$(archon workflow answer --ref "$(jq -r .ref <<<"$item")" \
          --choose "$(jq -r .option <<<"$item")" --json); then
          printf '%s\n' "$result" >&2
          failed=1
          continue
        fi
        if ! printf '%s\n' "$result" | jq -e '.ok == true' >/dev/null; then
          printf '%s\n' "$result" >&2
          failed=1
        fi
      done <<<"$items"
      exit "$failed"
```

An answer command exits non-zero when the answer is refused, including with `--json` (`ok: false`). An answer accepted while the run's resource is full exits 0: the run keeps its place and a continuation host continues it when a slot frees. If two handlers watch the same class, the second answer to the same pause is refused.

To keep two handlers from working the same item at all, each [claims](/reference/cli/#workflow-claim) an item before reading its evidence: `archon workflow claim --ref <ref> --as <handler> --json`. The item then carries `claim` in every list, read and feed batch, and another operator's answer is refused `claim_held` until the lease ends (15 minutes by default) or the holder runs `archon workflow release`. A handler skips an item whose `claim` names someone else. Claiming is optional: an item nobody holds takes anyone's answer.

A handler can also classify instead of answer. A cheap classifier lists the `kind: ask` items with no `class` label, asks a small model for a typed class, urgency and whether an agent can answer, and writes the result back:

```bash
archon workflow label --ref <ref> \
  --set class=ci-other --set urgency=high --set answerable=agent --json
```

The write merges: a key it sets replaces that key, a key it unsets is removed, and nothing else changes. A second handler then selects its class with `--label class=ci-other --label answerable=agent`. The labels are yours. Archon never reads `class`, `urgency` or `answerable`, and never decides whether a person or an agent answers.

## The queue contract

Everything above is also JSON, for scripts and agents. The list, the single read, the stream and `workflow wait` share the run projection for readable runs. An unreadable stored descendant is an exception: a batch can omit its blocked parent, while a single read or `workflow wait` can fail.

An ask a completed run left on its item is listed as an `ask` item with no `run`: its `askedIn` names the run that left it, its options carry a `cost`, and it carries a `context` and any `artifacts`. An ask with no recommendation carries `noRecommendation` instead when its stage said why it recommends none, and the text output prints it as `no recommendation: <reason>`. Answer or withdraw it by its `ref`. A question an operator has claimed carries `claim: { by, byProof, leaseEnds }`: the holder (`{ declared }`, the install operator's name for an operator that gave none, or `{ userId }`), how its name was established (`byProof`, as for an answer) and when the lease ends. It lapses at `leaseEnds` with nothing acting, and the field is then absent. The web console shows these asks on its **Needs you** pages, one row per item, which opens to answer them by `ref`.

Over HTTP the list also returns `answerRefusals`: each listed `ref` the caller may not answer, with the reason, by the one rule the answer route enforces: a kind that takes no answer first, then the permission of the run behind it, then another operator's claim. A `ref` absent from it is one the caller may answer.

It also returns `lines`: for each listed `stalled` item and each item no run holds, by `ref`, the lines `archon workflow attention` prints under that item's heading, its next step included. The web console's **Needs you** pages draw every item but a stall from these lines, so they say what the CLI says, its next step included. A stopped item's and a failed run's card also link the run. A stopped item's card offers **Restart** when it is `restartable`, with **Resume** before it when its `failed.resumeAfterFix` is set. A failed run's card offers **Resume**, **Restart** when its `restart` is `record`, and **Abandon**, but only **Abandon** while a restart of the run is open (`openRestart`), which its text names: abandoning the failed run then clears the card and leaves that restart to run, and a refused start that was the restart of a run (`restartOf`) offers **Restart** for that run. The failed run's own page offers no **Resume** either while a restart of the run is open: it names that restart, with the command that withdraws it while it waits. **Resume** checks for an open restart when you press it, so on a page or card read before the restart was made it starts nothing and says why; it does the same when that check fails. **Restart** starts the run again as [`workflow restart`](/reference/cli/#workflow-restart) does and shows the new run, that the restart is queued, or why it was refused; pressed again while that restart is open, it starts nothing and shows the same one. When a restart, a resume or an abandon with something to report closes its card, the page shows that result at the top instead, until you dismiss it or leave the page. **Abandon** asks first, here and on the run's page. The question comes from a fresh read of the run: while a restart of it is open, it says that restart still runs, with the command that withdraws it while it waits, and it says when that read failed. Once confirmed, it closes the card and says what it left behind: a kept checkout, a hold on the run, sub-runs that may still be running, or a parent run that stays paused. That message stays on the page you abandoned from, whether this one, the run's page or the Runs list, after the run reads cancelled. When it left nothing, it shows no message. A stalled run's card shows its node and open calls, and a button that ends all of that run's stalled turns, as `end-turn` does. A project's tab shows what this list returns for that project (`?project=`), and the install-wide page shows them all. When the server could not read every run (`degraded`), the page says so and offers to read again, also when nothing else is listed.

| Operation | CLI | HTTP |
|---|---|---|
| List | `archon workflow attention --json [--project <id\|name\|key> \| --all] [--label k=v]… [--sort age\|label:<key>]` | `GET /api/runs/attention?project=…&label=…&sort=…` |
| Count | `archon workflow attention --json --count-by project\|label:<key>\|answerer [--since <duration\|ISO>]` | `GET /api/runs/attention?countBy=…` |
| Notices | `archon workflow attention --notices --since <duration\|ISO> --json [--label k=v]… [--count-by project\|label:<key>]` | none yet |
| Stream | `archon workflow attention --watch [--notices \| --protocol [--after <cursor>]] --json [--project … \| --all] [--label k=v]…` | `GET /api/runs/attention/stream?project=…&label=…&level=…` (SSE) |
| Wait for a change | `archon workflow attention --wait [--after <cursor>] [--timeout <seconds>] --json [--project <id\|name\|key> \| --all] [--label k=v]…` | `POST /api/attention/feed` |
| Read one | `archon workflow attention <run-id> --json` | by its ref: `GET /api/attention/get?ref=<ref>` |
| Read one by ref | `archon workflow attention --ref <ref> --json` | `GET /api/attention/get?ref=<ref>` |
| Label | `archon workflow label --ref <ref> [--set k=v]… [--unset k]…` | `POST /api/attention/label` |
| Answer | `archon workflow answer --ref <ref> [--choose <id>… \| --recommended] [--text <text>]` | `POST /api/attention/answer` |
| Withdraw an ask | `archon workflow withdraw --ref <ref>` | `POST /api/attention/withdraw` |
| Claim an item before working it, or renew the claim | `archon workflow claim --ref <ref> [--minutes <n>] [--as <name>]` | `POST /api/attention/claim` |
| Release a claim | `archon workflow release --ref <ref> [--as <name>]` | `POST /api/attention/release` |
| Retry a refused start, or grant one refused at its start limit one more start | `archon trigger retry --receipt <receipt-id> [--binding <binding-id>] [--grant]` | `POST /api/trigger/retry` |
| Finish a hand-off an unread trigger file left incomplete | `archon trigger retry --ref stopped:<run-id>` | `POST /api/trigger/retry` |
| Withdraw a queued start (`unreadable_start`), or a refused one on no item (`refused_start`) | `archon trigger withdraw --request <request-id\|receipt-id> [--binding <binding-id>] [--as <name>]` | `POST /api/trigger/withdraw` |
| Recover a lost preparation (`preparation_lost`) | `archon trigger recover-preparation --receipt <receipt-id> --binding <binding-id> --owner <owner-id> --yes` | `POST /api/trigger/recover-preparation` |
| Give up on the run | `archon workflow abandon --run <run-id>` | `POST /api/run/abandon` |

An unreadable stored origin cannot become an item. Batch list and count results instead include
an optional `degraded` array with one `{ "type": "degraded", "reason": "run_unreadable", "runId": "<id>" }`
per reported paused run. `runId` identifies either the unreadable paused row or an affected readable paused parent whose unreadable descendant is not paused. A parent blocked on an unreadable paused descendant can be omitted because the child already has a report. An absent parent does not mean its block has cleared. Independent valid work stays available; counts cover readable matching items only.
Healthy results omit the array. Project views omit warning IDs because membership cannot be established;
label filters retain the warnings too. The console shows repair advisories beside actionable work,
and CLI text does the same. These diagnostics offer no resume or answer action and change no run state.
Use the safe unreadable run ID from operator logs to locate the data to repair; the warning may
name its readable parent instead. After repair, reload or read again.
No warning contains the stored origin, messages or credentials.

With explicit chat scope (`--chat-project-id <id>`), CLI list, count and watch use the selected project regardless of the working directory. Its ID, name or key is accepted by `--project`; other projects and `--all` are rejected. Without explicit chat scope, the CLI defaults to the working directory's project, `--project` names another project and `--all` covers the install. Every `workflow attention` form runs from any directory, registered or not. Over HTTP there is no working directory, so the default is the install. `--label k=v` is an exact match, and repeated filters must all match. `age` sorts the oldest pause first; `label:<key>` sorts by that label's value as a plain string. A single-run read returns null when the run has no item. The [CLI reference](/reference/cli/#workflow-attention) lists every flag.

### Queue items

```json
{
  "kind": "ask",
  "ref": "7c1e…:e0f4…",
  "project": { "key": "acme/web", "codebaseId": "c41f…", "name": "acme/web" },
  "priority": false,
  "revision": 1,
  "labels": { "ci": "other" },
  "pausedAt": "2026-10-14T07:58:02.000Z",
  "run": {
    "id": "7c1e…",
    "workflow": "deliver",
    "parentRunId": null,
    "fanOut": null,
    "context": {
      "artifactsDir": "/home/me/.archon/workspaces/acme/web/artifacts/runs/7c1e…",
      "transcript": "/home/me/.archon/workspaces/acme/web/logs/7c1e….jsonl",
      "workingPath": "/home/me/.archon/workspaces/acme/web/worktrees/fix-ci",
      "branch": "fix-ci"
    },
    "node": "base",
    "occurrence": "e0f4…"
  },
  "message": "CI on windows failed twice with EPERM. Retry, or stop?",
  "form": "select",
  "options": [{ "id": "retry" }, { "id": "stop" }]
}
```

- **`kind`** is one of the kinds above. A `usage_limit` item carries `resetAt` and `provider`, the provider whose limit was hit, read from the waiting node's failure record: the provider that node was bound to, or for a loop group the provider of the body failure it forwarded. A composed fan-out node is bound to none, and no record says which descendant's limit it forwarded, so its item has no `provider`; it is also absent when the record names none. `credential` names the credential that provider spent, `{vendor, source: 'archon', name}` for a stored one or `{vendor, source: 'native'}` for the provider's own login, never a value; `switchWith` is `{operation: 'credentialUse', vendor}`, the operation that sets that vendor's default. Both are absent when the failure record names no credential, as one written before Archon recorded it does. Its `run` has a `node` and no `occurrence`. An `unreadable` item carries `reason` and `detail`; it also covers these structural failures in a parent's sub-run tree: a sub-run with no row, or a tree that revisits a run or exceeds 500 runs.
- **`ref`** is the item's identity: it names this item and no other, and changes when the run moves to another pause. Treat it as opaque.
- **`run`** is the paused run that holds the item: its `id`, `workflow` and the fields below. Every item a workflow pauses for has one. The field is optional on an `ask` item, so read it as `item.run?.id`: an item that no paused run holds has no `run`, and its `ref` is all that names it.
- **`item`** is `{ id, projectKey, key }` when the run was started for an item (`--item`), or for a `workflow:` sub-run, when its top-level run was; absent otherwise.
- **`priority`** is true when that item has [priority](/reference/cli/#item), its own or from an item it is `part_of`, and false otherwise, including when there is no item. Text output marks such an item `priority` at the end of its heading. Setting or clearing priority commits no run event, so `--watch` reads it again each time it catches up and sends the item again when it changed.
- **`run.occurrence`** identifies an answerable pause; the item's `ref` already carries it. If a refusal does not name the current ref, read the item again before retrying.
- **`revision`** starts at 1 and grows by one with every label write on an attention wait. It stays 1 for other kinds, so it does not identify every change to an item.
- **`project`** is the project the run belongs to, never a label. `key` is the storage key [state documents](/reference/cli/#state) scope by, so `archon state --project <item.project.key>` reaches the same project. Copy it exactly when you pass `--project`. `codebaseId` is null for a project with no codebase row, such as a run in an unregistered directory (`@cwd/<basename>-<digest>`). Attention's `--project` (and `project` over HTTP and chat) names only a registered project, so it refuses such a key with `unknown_project`, as it refuses a mistyped one; that run is listed from its own directory, which scopes to its project, or with `--all`. A [rename](/reference/cli/#project-rename) changes the name and keeps the key. `project` is null only for a run with no trusted storage root.
- **`run.parentRunId`** is the run's direct parent for any child run, such as a `workflow:` sub-run or a fan-out child, and null for a top-level run.
- **`run.fanOut`** is `{ parentRunId, nodeId, index }` for a child of a `fan_out:` node, and null otherwise.
- **`pausedAt`** is when the pause opened. An item with no recorded opening, such as an `unreadable` one, has null and sorts after timed items.
- **`run.context`** holds pointers, never pasted content.

### Several items from one workflow

A workflow can [fan out one child per question](/reference/workflow-language/#several-independent-questions) with `max_parallel: all`. Each child pauses at its own attention wait, with its own question, choices and occurrence. A parent blocked on its children is never an item, and reading the parent returns only its first actionable descendant. To find every question, list the queue and select the items whose `run.fanOut.parentRunId` is the parent; `run.fanOut.index` keeps the original order.

```bash
archon workflow attention --json --all
archon workflow answer --ref <child-item-ref> --choose accept
```

Answer the children in any order. Each child applies its own answer at once. The parent stays paused until every child finishes, then reads their ordered results.

### Stream the queue

`--watch` follows every run in scope, including runs that start after the stream does, and writes a line only when someone has to act. It replaces polling the list. It runs until Ctrl-C, SIGTERM, or its reader closes stdout, then exits 0. On Windows a process kill is not a signal, so it ends the stream without that exit.

```bash
archon workflow attention --watch --json                  # this project
archon workflow attention --watch --json --all            # the whole install
archon workflow attention --watch --json --label stage=merge # one queue's questions
```

| `type` | Written when |
|---|---|
| `attention` | An item that takes an answer or a look opened or changed. The line carries the item with its message, options and recommendation. The items open at the start come first, with `snapshot: true` |
| `resolved` | An item this stream wrote closed: `reason` is `answered`, `withdrawn` when the run resumed, ended, was deleted or moved to a different pause, `replaced` (with `replacedByRunId`) when a newer run of the same workflow on the item replaced an ask, or `no_longer_listed` when an item that no run holds left the list and nothing stored says why. Stop working on it |
| `unmatched` | A label write moved an item this stream wrote outside `--label`. It is no longer yours |
| `terminal` | A run in scope ended with `status: "failed"`, where `cause` identifies the failed node when available (null for failures outside a node) and a launch failure has a `reason`: the refusal's own message when start refused the run in preflight, else the fixed "launch failed before the first node", or completed with `outcome: "failed"`: it ran to the end and judged the work unsuccessful, and `reason` says why in up to two short lines taken from what its `returns:` node said |
| `owner_lost` | The process on this host that a run or sub-run needs to move is gone; the line names the run the list names. A pending start that was admitted but that no process runs is in the list only |
| `degraded` | A run could not be read, so the stream may have missed something. The operator log names the run |
| `error` | The store can no longer read the stream's position. The last line; exit 4. Start the watch again |

The lines have the shape the [full protocol](#the-full-protocol-for-programs) gives them, and its table lists their fields. Without `--json` each line prints as text, and a line on stderr says what is being watched.

The text form is the one to sit on, for a person or an agent: an ask prints as a block you can answer without a second read.

```text
Needs attention now:
  7c1e4f0a-3b2d-4e6f-9a1b-2c3d4e5f6a7b  archon-merge  acme/web  paused 2m ago
    labels: merge=pr, pr=5496
    ask: Merge pull request 5496?
    Accept the recommendation: merge (high confidence). Review is ready and checks are green.
      `archon workflow answer --ref 7c1e4f0a-3b2d-4e6f-9a1b-2c3d4e5f6a7b:e0f4a2c8-5d1b-4f3a-8c6e-1b2d3e4f5a6b --recommended [--text <why>]`
    merge: Squash-merge it into dev.
      `archon workflow answer --ref 7c1e4f0a-3b2d-4e6f-9a1b-2c3d4e5f6a7b:e0f4a2c8-5d1b-4f3a-8c6e-1b2d3e4f5a6b --choose merge [--text <text>]`
    hold: Leave it open and stop.
      `archon workflow answer --ref 7c1e4f0a-3b2d-4e6f-9a1b-2c3d4e5f6a7b:e0f4a2c8-5d1b-4f3a-8c6e-1b2d3e4f5a6b --choose hold [--text <text>]`
    full question: archon workflow attention 7c1e4f0a-3b2d-4e6f-9a1b-2c3d4e5f6a7b
```

The block carries the workflow, the labels, the first line of the question under the node's id, the recommendation with its reason, each option with what it does, and one command per choice on its own line, each answering this occurrence by its ref, `<run-id>:<occurrence>` with the full run id. The rest of the message is one command away: `archon workflow attention <run-id>` prints it in full. A gate prints one command per decision it accepts, by its ref the same way; a sub-run's or fan-out child's gate is answered by the child's own ref. A failed run, a lost owner and an unreadable item name the run and the command that shows more (`archon workflow get <run-id>`). The close of an ask is one line, and says who answered when that was recorded. `archon workflow attention` without `--watch` prints the same blocks. `--json` is the complete machine form and carries every field.

Read the watch unfiltered. A filter between the watch and its reader can hold lines back: some shells replace `grep` with a tool that writes nothing to a pipe until its input closes, so an ask would arrive only when the watch ends.

Every JSON line carries `needs`, which says what the line asks of you:

| `needs` | Meaning | Lines |
|---|---|---|
| `answer` | Someone has to answer | `attention` whose item is an `ask` |
| `look` | Someone has to look, and the action is run control | `attention` for any other kind but `stopping`, such as a `stalled` run, a `stopped` item or a `run_failed` run; a failed `terminal`; `owner_lost`; `degraded`; `error` |
| `nothing` | Nobody has to act | every other line, including `resolved` and `unmatched`: a closed ask leaves nothing to do |

`needs` says what someone must do; the level decides what is shown. The watch writes the `answer` and `look` lines, and the `resolved` or `unmatched` line of an item it wrote, so you stop working on an ask that closed. It writes nothing else. A run that completed with any other outcome or was cancelled, and a run that resumed, produce no line. A `usage_limit` wait is written when it opens and closes: it continues by itself, but it can last days and you can end it sooner. `--watch --notices` adds those `nothing` lines, for a reader that also wants to know what happened to the work: every run that ended or resumed, and the [notices](#notices-what-the-work-did) runs emit. It still leaves out `ready` and `bookmark`, which only a program on `--protocol` reads. To learn that one run finished, use `archon workflow wait <run-id>`; to see what finished, `archon workflow runs`.

- **`--label` turns a queue or a class on or off.** Labels are the only routing: `--label stage=merge` writes only the items a wait labelled `stage=merge`, and one watcher per class is one process per `--label` set. Labels belong to attention waits, so `terminal` and `owner_lost` lines arrive for every run in scope whatever the filter.
- **A silent stream proves nothing.** The watch has no heartbeat, so no line can mean that nothing needs you or that the stream stopped reading. A program that must tell the two apart uses `--protocol` and its `bookmark` lines.
- **A restart starts from the open items.** The snapshot is the current open set. Runs that failed while nothing watched are not replayed; `archon workflow runs` lists them. Replay from a cursor is part of `--protocol`.
- **Act on the item, then answer by its `run.id` and `run.occurrence`.** An answer to an item someone else answered first is refused, so a `resolved` line you have not read yet cannot make you answer twice.

### Notices: what the work did

A run that ends says nothing about what it did: a queue pass that merged three pull requests and one that found nothing both complete. A notice is how a workflow says it. A node calls `archon workflow notice "<text>" --label k=v` (or `notice()` from [`archon:script`](/guides/script-nodes/#the-script-api)) when something worth knowing happened, and the engine records it with the run. A notice never pauses the run, holds no slot and cannot be answered.

```bash
archon workflow notice "Merged pull request 7 into dev" --label kind=merged --label pr=7   # inside a node
archon workflow attention --watch --notices --all            # as it happens, with everything that needs you
archon workflow attention --notices --since 24h --all        # what was done since yesterday
archon workflow attention --notices --since 24h --all --count-by label:kind
```

Each notice prints as one line: when, what, its labels.

```text
2026-11-11T14:02Z  Merged pull request 7 into dev  kind=merged pr=7
```

With notices, one command answers each of the simple questions someone asks the seat:

| Question | Command |
|---|---|
| What merged today? What did the factory do since 08:00? | `archon workflow attention --notices --since 2026-11-11T08:00:00Z --all` for a time of day (an ISO time with its offset), or `--since 8h` for the last eight hours; add `--label kind=merged` for one kind |
| What is building right now? | `archon workflow status --all`: every running or paused run, each with its `Notice:` line, the latest notice it emitted |
| What is waiting for me? | `archon workflow attention --all` |

The labels in these commands are examples: a workflow chooses its own. For the second question to have an answer, a run says what it is about when it starts the work, for example `archon workflow notice "Building issue 12" --label kind=build --label issue=12`.

- **Only a reader who asks receives them.** A notice is a `notice` line with `needs: "nothing"`, so the plain `--watch` never writes one; `--watch --notices` and `--protocol` do. `--label` selects notices the way it selects items.
- **Node-emitted labels are the workflow's own.** Archon does not interpret them. What deserves a node-emitted notice, and which labels it carries, is the workflow's decision, like what deserves an ask.
- **A live run carries its latest notice.** `archon workflow status` prints it as `Notice:` under the run, and `--json` gives each run a `notice` of `{ at, node, text, labels }`, or null when it emitted none. That is what the run is about now, with no second read.
- **The window list is the recap.** `--notices --since` reads the recorded notices of the window, oldest first, and `--count-by` counts them per project or per label value. `--json` prints `{ ok, action: "attention", scope, since, notices }`, each notice with `at`, `runId`, `workflow`, `parentRunId`, `project`, `node`, `text` and `labels`.
- **A notice is not a log.** The text is one line of at most 300 characters, with at most 16 labels, neither with control characters, and a run may emit 50. An emit past a bound exits 1 and says which. Details belong in an artifact; keep secrets out of the text, which every reader of the stream sees.
- **The notice command requires a node of a running run.** The command reads the run and node from the environment Archon gives a node, as `archon state` does, and refuses anywhere else. A node of a [container run](/guides/container-isolation/) cannot: it has no host CLI to call, so `notice()` throws `HostCommandError` there.

The engine also records a notice when a `trigger fire` with a delivery ID and source run is skipped by resource admission, if the source run has room in its shared 50-notice allowance. It belongs to the source run even after it ends, with `node: null` and engine-owned labels identifying the binding, resource and blocker (`kind=trigger_fire_skipped`). At or above the ceiling, admission records the skip without a notice; the skip remains visible through `archon trigger inspect`. Scheduled skips and fires without a delivery ID or source run produce no notice. These notices share the same bounds and listing/watch paths; see [trigger admission](/guides/workflow-triggers/#choose-a-resource-capacity-and-overlap-policy) for preparation failure behavior.

The engine records one as a run starts, too, with `node: null`, when the start has something for you: a run's worktree was created but still needs you, such as one Git could not unlock, goes without a [`copyFiles`](/reference/configuration/#worktree-file-copying-worktreecopyfiles) or [`linkFiles`](/reference/configuration/#worktree-linked-files-worktreelinkfiles) entry, or was cut from a clone Archon keeps that holds commits on no remote branch or uncommitted changes to tracked files (`kind=worktree_creation_warning`, on the run that works in it, a sub-run included), a [misnamed pack settings file](/reference/workflow-language/#pack-settings), or a deprecated pack. The run goes on. The same text is in the run's startup message, its transcript and `archon workflow get`. Text that does not fit a notice is not cut: the notice then says so and names `archon workflow logs <run-id>`, which has all of it.

### The full protocol for programs

`--watch --protocol --json` is the stream for a program that keeps its own copy of the open set. It writes every change across every run in scope, with a `ready` marker, a `bookmark` heartbeat and a line for every run that ends or resumes, and it can replay from a cursor with `--after`. A person or an answering agent does not need it: the plain watch above is a filter over this stream.

A stream starts with one `attention` line per readable open item, with `snapshot: true`, and one identifier-free `degraded` warning for each batch report of an affected paused run (an unreadable row or a readable parent whose descendant cannot be read), then a `ready` line. Startup awaits acceptance of each line before `ready`. Without degradation, the snapshot is the complete open set: an item you held that is absent is gone. With degradation, absence alone cannot establish that work is gone. After `ready`, the stream follows every change the store commits, whichever process made it: a detached run, a trigger, the server, another host on the same database.

| `type` | When | Fields |
|---|---|---|
| `attention` | An item opened or changed | `cursor`, `snapshot`, `project`, `workflow`, `parentRunId`, `item` |
| `resolved` | An item this stream sent closed or was replaced | `cursor`, `project`, `ref`, `runId`, `workflow`, `parentRunId`, `occurrence`, `reason`; with `reason: "answered"`, also `answeredVia`, `answeredBy`, `answeredByProof`, `answeredFromRun` and `answeredAt` |
| `unmatched` | A label write moved an open item outside `--label` | `cursor`, `project`, `ref`, `runId`, `workflow`, `parentRunId`, `occurrence`, `revision` |
| `terminal` | A run ended | `cursor`, `project`, `runId`, `workflow`, `parentRunId`, `status`, `outcome` (the outcome a completed run declared: `succeeded`, `failed` or a named value such as `built`; null otherwise), `cause`, and `reason` on a launch failure or failed outcome |
| `resumed` | A failed run resumed, an engine-cancelled fan-out child recovered, or a paused run, or a running run whose owner was gone, resumed and cleared a stored error | `cursor`, `project`, `runId`, `workflow`, `parentRunId`, `status: "running"` |
| `owner_lost` | The process on this host that a run or sub-run needs to move is gone; the line names the run the list names | `cursor`, `project`, `runId`, `workflow`, `parentRunId`, `observedStatus` |
| `notice` | A node or the engine [recorded a notice for a run](#notices-what-the-work-did) | `cursor`, `project`, `runId`, `workflow`, `parentRunId`, `at`, `node`, `text`, `labels` |
| `ready` | Initial snapshot delivery finished; coverage may be degraded | `cursor` |
| `bookmark` | 30 seconds passed with no other line, and the stream read the store up to `cursor` | `cursor` |
| `degraded` | A snapshot item cannot be read or projected, or repeated failure to project a run; coverage may be incomplete. The stream keeps running | `cursor`, `reason: "run_unreadable"` |
| `error` | `--after` named a cursor this install did not issue, or the store no longer reads the stream's position. The last line; exit 4 | `error: "cursor_invalid"` |

- **Every line carries `needs`**, as the [plain watch](#stream-the-queue) describes it. A stream started with `--after` cannot know which items the earlier stream held, so at `level=quiet` it sends every `resolved` and `unmatched` line.
- **`answeredBy` is who answered an attention wait**, when the answer recorded it: `{ "declared": "<name>" }` for the operator's name (an operator token's name, which the token proves, or else a name given with `--as` or the install operator's name, which Archon does not check), or `{ "userId": "<id>" }` for an answer through a chat platform or the signed-in web console. It is null for an answer that named nobody.
- **`answeredByProof` is how `answeredBy`'s name was established**: `token` when an operator token named it, `declared` when a name given with `--as` or the install operator's name did, which Archon does not check. It is null when the record does not say: a user's answer, a gate, or an answer recorded before Archon kept it.
- **`answeredFromRun` is the run an answer was given from**: `{ "runId", "nodePath" }` when a workflow node answered an attention wait, and null for an answer from outside a run. No flag or request field sets it: Archon reads it from the node's environment, which a node process can change. Archon does not verify it, so treat it as attribution and never as proof: an approval or permission rule must not depend on it. An answer can carry both it and `answeredBy`.
- **Keep an open set keyed by the item's `ref`.** Each `attention` line replaces the item with that `ref`, including when its kind or `resetAt` changes while `revision` stays 1. `resolved` and `unmatched` carry the `ref` of the item they close; remove that one. A `resolved` line's `reason` is `answered`, or `withdrawn` when the run resumed, ended, was deleted or moved to a different pause. For an [ask](/reference/workflow-language/#asks-decisions-a-run-leaves-on-its-item) a completed run left, which no run holds, the reason is read from the stored ask: `answered` (with who answered), `withdrawn`, or `replaced` with `replacedByRunId`, the run whose newer set replaced it. Any other item no run holds closes as `no_longer_listed`: the stream saw it leave the list and nothing says why. When a run moves to a different pause, `resolved` closes the old `ref` before the `attention` line with the new one. `runId` on these two lines is the run that held the item, and is absent when no run held it.
- **Deliveries are at least once.** Replacing by `ref` is idempotent, so apply every `attention` line, whatever its kind: store the item it carries in place of the one you hold for that `ref`. Never skip a line because its `ref` and `revision` match what you hold. `revision` counts label writes on an attention wait and nothing else, so a `usage_limit` item's `resetAt` can move, and a `usage_limit` item can become `unreadable`, while it stays 1. To avoid acting twice on a question (an `attention` line whose item is an `ask`), dedupe that work on `(ref, revision)`: the question, its options and its labels do not change otherwise. Dedupe `terminal` and `resumed` on `(runId, cursor)`. `owner_lost` is a live observation and is not replayed. Only a run whose recorded owner is on this host and user can be reported lost.
- **Reconnect from a cursor before any event you did not finish.** A cursor names a feed event, and one event can emit two lines with the same cursor (`resolved` then `attention`, or `resolved` then `terminal`). `--after <cursor>` skips the whole event, so checkpoint only on a handled `bookmark` or from before the partly handled event. The new stream sends the snapshot and `ready`, then replays readable changes after the cursor. If the cursor is rejected, reconnect without `--after`.
- **A silent stream is not reading.** A stream that cannot read the store sends no `bookmark`, so no line for well over 30 seconds means it is stuck.
- **`degraded` means gaps.** The operator log names the run that failed to project; the warning does not. Repair the read failure, reconnect to refresh the open set, and replay from a cursor before the gap to recover missed transitions. The stream sends no recovered signal.
- **Filter by parent.** Every run line carries the run's `workflow` and `parentRunId`, the same values as the queue item's `run`. A `workflow` of null means the stream had no run row to read, because it was deleted or because no run holds the line's item, so that line's `parentRunId` says nothing. Keep top-level runs with `workflow != null and parentRunId == null`, or one parent's direct children with `parentRunId == "<run-id>"`. `ready`, `bookmark`, `degraded` and `error` have no `workflow` field and must pass through the filter, for example `jq 'select((has("workflow") | not) or (.workflow != null and .parentRunId == null))'`.
- **A failed run says where it failed.** On a `terminal` line with `status: "failed"`, `cause` is `{ node, errorClass }`: the first failed node from the run's terminal record, and the failure kind that node's failure recorded, such as `exec_failed` or `timeout`. `errorClass` is null when the failure recorded no kind, as older runs did. `cause` is null for other statuses, for a run that failed outside a node, and for a run that ended before terminal records existed. A replayed line keeps the cause it had, even after the run resumed and failed again. For a recorded `launch_failed` event, `cause` is null and `reason` says why: when start refused the run in preflight, up to two lines of at most 200 characters from the refusal's message, else `["launch failed before the first node"]`. It is stable on replay too. The line carries no other error text; read it with `archon workflow get <run-id>`, which prints the first line of the failed node's error as `Reason:`, falling back to the run's own error when no failed-node error is available, including launch failures.
- **A failed outcome says why.** On a `terminal` line with `outcome: "failed"`, `reason` is up to two lines of at most 200 characters from the value the workflow's `returns:` node produced: its first lines when it is text, or its text fields as `key: text` when it is an object. A workflow that reports a failed outcome should put its diagnosis there. `reason` is absent when the node returned no text. The text watch prints these lines under the run, and `archon workflow get <run-id>` prints them as `Reason:` and carries them as `reason` in `--json`.
- **`--label` filters `attention`, `resolved` and `notice`.** `terminal`, `resumed` and `owner_lost` arrive for every run in scope. A label write that leaves an item outside the filter sends `unmatched`.
- **Items report the row when the stream read it.** The stream reads about once a second, and PostgreSQL wakes it on each commit. A pause opened and answered between two reads may never appear. A [`stopped`](/guides/workflow-triggers/#when-nothing-follows-a-run) item appears on the read after an event of a run on its item, such as the run that stopped it ending. One held back by an item it depends on appears on the read after the event that closes that item, such as the run that ends it or that ends the last member of its work order, however nested. One no event announces, such as a refusal recorded after its run ended, appears within 30 seconds. A stopped item the stream already sent closes or changes within a read.

The stream only reads. Stopping it affects no run.

### Stream over HTTP

`GET /api/runs/attention/stream` is the full protocol as server-sent events. Add `level=quiet` to receive only the lines the plain `--watch` writes, or `level=notices` for the lines `--watch --notices` writes; `level=protocol` is the default. A `level=quiet` stream that resumes from `Last-Event-ID` also sends every `resolved` and `unmatched` line, because the server cannot know which items the earlier connection sent; ignore one for an item you do not hold. Each line above is one event, and the event's `data` is the line exactly as `--watch --protocol --json` writes it, `needs` included, so switch on its `type`. Events have no `event` name, so one `onmessage` handler receives every line. The scope is the whole install unless `project` names one; `label=k=v` repeats as on the list route. It needs the same API access as the list route.

The event `id` is a cursor to resume from. A browser `EventSource` sends the last one back as `Last-Event-ID` when it reconnects, which works as `--after` does: the new stream sends the snapshot and `ready`, then replays readable changes after that cursor. The id is the cursor of the last event whose lines were all sent, so a reconnect can repeat lines of the event in progress but never skips one. Handle repeats as the notes above say. Some lines carry no `id`; the client keeps the one it has.

On an `error` line the server ends the stream. Close the `EventSource` and open a new one without `Last-Event-ID`; the lines before `ready` are the open set. The stream ends when the client disconnects.
