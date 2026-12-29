---
title: Start workflows from schedules and signed webhooks
description: Configure governed workflow starts from native schedules, GitHub events, and Standard Webhooks.
category: guides
area: workflows
audience: [user]
status: current
sidebar:
  order: 10
---

Clock times, native schedules, GitHub events, and Standard Webhooks deliveries start ordinary governed workflow runs through triggers. A trigger binding selects the workflow, execution user, inputs, execution host, shared resource, and overlap policy. The clock, schedule or webhook decides when to request a start; it does not bypass workflow validation, provider configuration, isolation, or resource admission.

Schedules and event bindings are deployment configuration. They do not belong in workflow YAML.

Every binding names a `hostId`. A host prepares accepted work for its own ID, admits it, and starts the run. Two hosts ship with Archon:

- The server, for the install's trigger host and the host IDs it adopted (see [the install's trigger host](#the-installs-trigger-host)), the same host `archon pack bindings` defaults to when both run on the same install with the same environment. When `pack bindings` runs elsewhere, such as outside the server's container, pass `--host` with the host the server serves. It prepares and starts work as soon as a webhook receipt commits, and it checks for queued work every few seconds, so a queued start begins shortly after the run blocking it ends. At start it logs `resource_start_host_enabled` with the host it serves, where that came from and the adopted IDs. It reads the host at start, so restart it after you change the file. When several machines share one database, each needs its own host ID: two machines on the same ID would each prepare the other's starts.
- The CLI, through `archon trigger fire` and `archon trigger drain --host <hostId>`. Each admitted run executes in its own detached `trigger execute` process, and when that run ends the same process drains that host and this install's hosts again, so queued work and [starts the end caused](#start-a-stage-when-a-run-on-an-item-ends) are admitted with no other command.

Both hosts use the same admission records, so a server and a scheduled CLI command can serve the same host ID without starting a run twice.

## The install's trigger host

Every start this install records for itself, a hand `workflow run`, a `workflow restart` or a start from the server, is recorded on one host ID, and every drain on the install covers it, so such a start is admitted when the run it waits behind ends. The ID is kept in `ARCHON_HOME/trigger-host.json` as `{ "hostId": ..., "adoptedHostIds": [...], "fileHostIds": [...] }`, created the first time a command needs it. Then it takes the one host the trigger files in `ARCHON_HOME/triggers` name, so the bindings and the install's own starts share one queue per resource, or, when the files name none or several, the machine's host name at that moment. It does not change when the host name does, as a macOS `.local` name does with the network. `ARCHON_TRIGGER_HOST` overrides it; a file first created under the variable takes its host and adopts nothing. A container whose `ARCHON_HOME` is not on a volume loses the file, so set the variable there. `adoptedHostIds` holds the spellings of the machine's host name that an earlier Archon recorded hand and server starts on, so those queued starts keep draining: the host name when the file is written, and every host a queued start was recorded on that is that name, or the host the file chose, but for case and a trailing `.local` (macOS reports `Name.local` or `name` over time). A host of another name is not adopted, so on a shared database another machine's starts stay its own. Remove an adopted ID once `archon trigger drain --host <id>` admits nothing more there. `fileHostIds` holds every host a trigger file in `ARCHON_HOME/triggers` has named, and every `hostId` an [event binding](#change-event-sources-and-bindings) of a source with [`observe`](#without-a-webhook) has named, and keeps it after its last file is removed, so a start waiting on that host is still drained here, and one a run caused is [refused on its item](#check-bindings-after-an-update) instead of starting with the removed binding. A binding of a source without `observe` does not make its host one this install drains: on a shared database it may be another machine's. An event binding's host is never chosen as the install's own `hostId`. `archon trigger add` and `archon pack bindings --apply` add a host when they place its file, and those two and `archon trigger remove` add the hosts every current file names before they replace or remove one; the host of an event binding added with `archon event`, or of a file placed by hand or by an earlier Archon, is added by the next command that reads the hosts, such as a run end, a drain or a wake pass. Nothing removes an entry: release a host by deleting it from `fileHostIds` once `archon trigger drain --host <id>` admits nothing more there; a host a file still names comes back. A host whose last file was removed before Archon kept this list is not in it: add it by hand, or drain it with `--host`. A file that does not read stops every command that needs it and names the file: repair it, or delete it to choose again, after which starts queued on the old ID need `archon trigger drain --host <old-id>`. `archon trigger whoami` prints the host as `triggerHost`: `{ hostId, adoptedHostIds, fileHostIds, from }`, `from` being `trigger-host.json` or `ARCHON_TRIGGER_HOST`. A start queued on a host this install does not drain is listed in `archon workflow attention` as `undrained_start`, with its host, the run it was queued behind and `archon trigger drain --host <host>`.

## Find runs needing your input

The console's **Needs you** page lists everything that waits on you across the install, and a project's **Needs you** tab lists the same for that project, with the same actions. The all-projects runs list links to the Needs you page with how many things wait, the count the sidebar shows; a paused run's card in that list can still be answered there. Both pages include triggered runs and runs older than the first page of the feed. A `wait: attention` run shows its question with answer controls for its form and **Cancel** and **Abandon** actions. Any paused run can be ended from its own page or its card in the runs list with **Cancel**; when no process executes the run, Cancel says so and offers **Abandon**. A run whose owner is gone is listed as **Owner gone** with its item, behind which later starts of its workflow on that item wait, and with **Abandon** and, if it had begun, **Resume**; the engine never ends it by itself. An admitted start no process runs is listed as **Not started**, with the command that starts it. A paused run that cannot be read is listed as **Repair needed**, and one no host continues, such as one whose worktree was removed, as **Cannot continue**, each with the reason. The run's own page shows the same answer controls under its log, and for a run listed as one of these three the same reason and actions.

If stored run data cannot be read, the console shows a separate repair advisory without answer or abandon controls. These runs receive no browser or chat attention notice. Operator logs identify the unreadable runs without exposing stored origin contents; repair the data and read again. See [incomplete attention reads](/getting-started/operate/#the-queue-contract).

Keep the console open to receive live updates from runs started by another process. Resuming still requires the server to have access to the run's working path.

## Get notified with the console closed

In **Settings → Alerts**, enable **Also notify this browser when the console is closed** and allow notifications. Subscription requires a signed-in web user or an identity supplied by your trusted authentication proxy. Push works over HTTPS or localhost in a browser supporting Web Push. On iOS, first install Archon as a home-screen web app.

Every opted-in browser on this install receives notices for `wait: attention` pauses, including runs started by the CLI or triggers. Pauses already shown inline by a chat plugin are excluded. A run notified for a pause also gets a completion notice. A running run whose open tool calls stop reporting progress sends one notice per stall, which names the node and the tools; nothing is sent when the stall clears. Notifications otherwise name the workflow and the kind of attention; messages, tool titles, command lines, outputs and identities stay in Archon. Click the notification to open the run page and act there.

The first browser subscription quietly records existing pauses and stalls as a baseline. New occurrences are delivered once across scans and server restarts. Archon sends before recording delivery, so a crash can cause a duplicate. If only some browsers receive a push, the next scan retries every browser. These duplicates replace the same browser notification because its tag is the run ID. There is no per-browser delivery ledger.

Disable the toggle to unsubscribe this browser. Expired subscriptions are removed when the push service returns 404 or 410. With no subscriptions, no pushes or delivery rows are written. In-tab alerts remain an independent setting.

Archon generates VAPID keys once in `ARCHON_HOME/web-push-vapid.json`, with owner-only file permissions. Preserve that file with the install's state: replacing it invalidates existing browser subscriptions. Browser vendors carry the encrypted minimal push payload; Archon needs outbound HTTPS access to their push services.

## Get notified in chat

A chat plugin that declares the `attentionNotices` capability can post to a
channel when a run needs attention. Add a route to `~/.archon/config.yaml`; repository
config cannot carry routes:

```yaml
attentionNotices:
  - platform: slack
    destination: C0123456789
```

`destination` is passed to the plugin unchanged; its meaning, such as a channel id, belongs
to the plugin. Restart the server after changing routes. A route whose platform has no
installed plugin, or whose plugin lacks the capability, is logged at startup and shows as
`misconfigured` in `/api/health`; the server still starts.

Each route receives one message per `wait: attention` pause occurrence,
across scans and server restarts, including runs started by the CLI or triggers. The message
carries the wait's form and options, so the plugin can offer them as
actions. A re-ask of the same wait is a new occurrence and gets a new message. A run notified
for a pause gets one follow-up when it finishes, in the conversation the plugin returned for its notice.
Pauses of runs started from a chat thread whose plugin renders run events are excluded: they
already show in that thread. Archon sends before recording delivery, so a crash can cause a duplicate.

A plugin that also declares `stallNotices`, as the Slack plugin does, gets one message per
stall: a running run whose open tool calls stop reporting progress. It names the node, the
time of the last progress and the tools, not their command lines. Nothing follows when the
stall clears, and a stall alone sends no follow-up when the run finishes. A stream that makes
progress and stalls again is a new stall. A stall whose process is gone is not sent.

A new route records pauses and stalls that are already open as a baseline instead of sending them. Until the
route has delivered or baselined anything, it baselines again at each startup, so a pause
that opens while the server is down is not sent for a route that has never had a pause. After
that it no longer baselines: a route that is removed and added again is sent the pauses and
stalls that opened in between and are still open.

Actions from chat go through the plugin's allowlist, its identity resolution and the same
authorization as every surface: the run's starter or an admin may act. A chat member acts as
the Archon user their platform identity resolves to; link it to your existing user with
`archon user link <id> slack:U123` to act on runs you started elsewhere.

## Show progress on the item's tracker

Archon can keep one status comment on the issue or pull request an [item](/reference/cli/#items) is about, and post a new comment when someone has to act or the work is over, so someone reading the tracker sees what Archon is doing with it without opening Archon. It is off unless `~/.archon/config.yaml` turns it on; repository config cannot carry it:

```yaml
itemTracker:
  includeUsage: false   # cost and token counts on the comment; off unless true
  projects:
    - project: acme/widgets                     # the item's project, as GET /api/items shows it
      repo: { host: github.com, path: acme/widgets }
      keys:
        - { prefix: 'issue-', kind: issue }     # item issue-42 is issue 42 of acme/widgets
        - { prefix: 'pr-', kind: pr }           # item pr-17 is pull request 17
```

An item names its tracker subject only through its key. The rest of the key after a prefix must be a plain number (`issue-42`, not `issue-042` or `issue-42a`), and no prefix in a project may start another. An item whose key matches no rule gets nothing. Give runs those keys with `workflow run --item issue-42` or `trigger fire --item issue-42`; a stage that a run-ended binding starts stays on the item of the run that ended.

The status comment carries the marker `<!-- archon-item-status -->` and lists the item's runs in the order they started: the workflow, `in progress` or how it ended (`completed`, `failed`, `cancelled`), and the outcome it completed with. Below the table it links the newest pull request a run on the item opened through `archon forge pr.create`. The comment is written when a run on the item starts and edited when one ends or resumes, never for progress inside a run, so after the first post an edit sends no notification. Archon writes it one way: nothing reads the comment back.

A new comment is posted once for each of these, each with its own marker, so a retry edits it instead of posting twice:

- **A question.** A run on the item paused at an attention wait: the wait's message, its options and recommendation, and one command per choice it accepts, each answering by the pause's ref: `archon workflow answer --ref <run-id>:<occurrence> --choose <option>`. Marker `<!-- archon-item-question: … -->`.
- **An ask.** A completed run left an [ask](/reference/cli/#workflow-answer) on the item: its question, context, options with what each does and costs, the recommendation, and `archon workflow answer --ref ask:<id> --choose <option>`. Marker `<!-- archon-item-ask: <id> -->`.
- **A ruling.** A ruling recorded on the item with [`archon ruling record`](/reference/cli/#ruling): its text and when it was recorded, never who recorded it. A ruling withdrawn before the tracker saw it is not posted. Marker `<!-- archon-item-ruling: <id> -->`.
- **The result.** A run on the item ended, no run on the item is still live, no ask is open, and no stage that a [run-ended binding](#start-a-stage-when-a-run-on-an-item-ends) started on the item is still waiting for its run: the stage that ended last, how it ended, its outcome and the proposed change. A result held back by an open ask is posted once the ask is answered or withdrawn. While a run on the item cannot be read, no result is posted and the status comment says so. Marker `<!-- archon-item-result: <run-id> -->`. A run that resumes and ends again edits its result comment to show the new end, also when `archon serve` did not see it running in between.

Answer from the commands; a reply on the tracker is not read.

Archon adds no local paths, user names or ids, prompts, chat messages, node progress, logs, run results or error text to a comment; a failed run shows only its status. The text of a question, an ask or a ruling is posted as it was written, except that the token used for the write and any key in a published format [is masked](/reference/forge/#secrets-in-a-writes-text). Anything else its author put in it is what the tracker shows. Cost and token counts appear only with `includeUsage: true`.

A server is optional. Three paths bring the tracker up to date, each with the same pass over every tracked project:

- **`archon serve`** runs a pass every 5 seconds.
- **A CLI process that may have started, paused, resumed or ended a run**, such as `workflow run`, `workflow answer`, `workflow cancel` or `trigger fire`, runs one pass on its way out, after the command's work. A detached run's own process runs one when the run ends. A tracker pass never changes the command's exit code; a pass it could not finish is logged and left for the next one.
- **[`archon tracker sync`](/reference/cli/#tracker)** runs one pass on demand, for example from a schedule, and reports what it posted.

One pass per project runs at a time, across every process on the database, so a server and a CLI process never post the same comment twice or edit the status comment out of order. A pass that finds another process running the project's pass asks it for one more pass and leaves the work to it; the server's timer does not ask, since it comes back in 5 seconds. A pass held by a process that is gone is taken over once the holder's own host can prove it gone. A holder on another host stays held until that host runs a pass, or until [`archon tracker release --project <key>`](/reference/cli/#tracker) lets go of it. The release cannot check whether a holder on another host stopped: a holder still running its pass keeps posting while the next pass runs, so the two can post a comment twice or edit the status comment out of order. Release a holder on another host only after confirming its process is gone.

Writes go through the forge plugin's `workitem.comment.upsert` operation. Each process checks each project's plugin before its first pass. A plugin that does not claim the host, lacks the operation or has no credential, or a `forge:` config Archon refuses, is logged as `item_tracker.misconfigured`, and that project gets nothing while it stays so: the server shows it as `tracker:<project>` with state `misconfigured` in `/api/health`, and `tracker sync` reports it and exits 1. A running server checks a misconfigured project again at most once a minute, and logs only a change in the problem. Once a check passes (a fixed forge config, a plugin added with `archon plugin add`, a credential set), the project turns `active` and is logged as `item_tracker.activated`, with no restart. If no process had activated the project before, it counts as on from that activation: anything that ended while it was misconfigured is recorded as shown, not posted, as described below. A write that fails is logged as `item_tracker.write_failed` and stays owed for the next pass; one the forge refuses for good, such as a key naming an issue that does not exist, is not retried by the same process, so a running server tries it again only after a restart and each CLI pass tries it once. A failed write never fails or delays a run.

Turning the tracker on writes nothing for what an item already holds: the first process to activate a project records the ended runs, open questions, open asks and rulings already there as shown. The server activates at startup, a CLI process before it can start, resume or pause a run, and `tracker sync` before its pass. The tracker counts as on from that first activation; anything that happens after it is posted by the next pass, whichever process runs it. Two installs, or two projects, that map the same issue edit the same comment, which is not supported.

## Find your run-as user ID

Every binding names the Archon user whose provider configuration and credentials the run uses, as `runAsUserId`. To use your own CLI identity, run:

```bash
archon trigger whoami
```

It prints `runAsUserId`, the ID to put in the binding, and `cliIdentity`, the name it resolved from `ARCHON_USER_ID` or `$USER`. It creates the Archon user for that identity when none exists yet. Use the same store for this command and the host that executes the binding: the same `ARCHON_HOME` with `store: files`, or the same `DATABASE_URL` with database storage. User IDs belong to that installation store.

A workflow pack can declare the bindings it recommends. [`archon pack bindings`](/reference/cli/#pack-bindings) writes them as the files described below for one repository. With `--apply` it also registers them: all of them on an install that has none. After a pack update, run it again to bring them in step: a binding you turned off stays off, and one the pack gained is added.

## Configure a native schedule

Create `/Users/alice/.archon/triggers/repository-refresh.json`:

```json
{
  "version": 1,
  "sourceInstanceId": "macbook-repository-refresh",
  "binding": {
    "bindingId": "repository-refresh",
    "bindingRevision": null,
    "hostId": "alice-macbook",
    "runAsUserId": "2a568f73-e217-40ca-b17d-a784d19fd43a",
    "resource": "github:acme/widgets:refresh",
    "overlap": "queue",
    "launch": {
      "cwd": "/Users/alice/Projects/widgets",
      "workflowName": "refresh-repository-state",
      "inputs": {
        "repository": "acme/widgets"
      },
      "isolation": {
        "kind": "default"
      }
    }
  },
  "schedule": {
    "intervalSeconds": 1800,
    "runAtLoad": true
  }
}
```

The workflow declares the input the binding passes, so a typo in the binding fails preparation instead of reaching the run:

```yaml
name: refresh-repository-state
inputs:
  repository: { required: true }
nodes:
  # ...
```

`intervalSeconds` is required and has no default. `runAtLoad` is also required. Set it to `true` to request one start when the scheduler loads the job, at install and at each login, or `false` to wait for the first interval.

A `schedule` counts an interval. To start work at a time of day, use [`clock`](#start-at-a-clock-time) instead. A configuration without either is a [fire-only binding](#start-a-binding-only-with-trigger-fire).

Test the binding once before installing it:

```bash
archon trigger fire --binding /Users/alice/.archon/triggers/repository-refresh.json
```

The command returns a durable receipt and disposition, then runs accepted work in the background. Install the timer after the one-shot request succeeds:

```bash
archon trigger schedule install --config /Users/alice/.archon/triggers/repository-refresh.json
```

The timer belongs to the operating system's own scheduler: a LaunchAgent on macOS, a systemd user timer on Linux, and a Task Scheduler task on Windows. Archon installs only jobs named `com.archon.trigger.*` (on Windows, under the `\Archon\` task folder). Each job runs `trigger fire --config <file>` as the installing user — the spelling an installed job has always been written with, which `trigger fire` still reads as the binding file — with the absolute executable and arguments, the working directory, `ARCHON_HOME`, and the `PATH` of the shell that ran `install`, so scheduled runs find `bun`, `uv`, `gh`, git credential helpers, and provider CLIs where your terminal finds them. A scheduler's default `PATH` lacks them; launchd's is only `/usr/bin:/bin:/usr/sbin:/sbin`. Its output is appended to `ARCHON_HOME/schedules/com.archon.trigger.<id>.log`, and `archon trigger schedule status --binding <file>` reports whether the timer is installed and when it last ran. See [trigger schedules](/reference/cli/#trigger-schedules) for what each platform writes.

A tick's environment holds what the scheduler gives every job, plus that working directory, `ARCHON_HOME`, and the recorded `PATH`. Nothing else from your shell comes along. Archon loads `ARCHON_HOME/.env` at each tick, as it does at any start, so put any other variable a run needs there. Credentials stay where their provider keeps them: the `gh` login, Git Credential Manager, a provider CLI's own login. A credential that exists only as a variable in your shell is not there: keep it with its provider.

### Check bindings after an update

Run `archon trigger check` after a pack or engine update. It reads every binding file in `ARCHON_HOME/triggers`, and every timer `schedule install` installed for this `ARCHON_HOME`, wherever the timer's config file is: it reads the job definitions the scheduler holds, so a timer installed with `--config` pointing outside the triggers directory is checked too. It reports a binding whose started workflow is missing or does not load, or does not declare an input the binding passes, and a timer, [clock rule](#start-at-a-clock-time) or [`on` binding](#start-a-stage-when-a-run-on-an-item-ends) that lacks a required input, by the same validation a start runs, against the definitions a start without an item reads: the binding's base branch as fetched now by the binding's run-as user, with the launch checkout's uncommitted changes on top (see [where a run reads its definitions](/reference/configuration/#where-a-run-reads-archonconfigyaml)). When the base's remote cannot be read, the problem's `fix` says how to restore the read; it does not remove the binding. A [fire-only binding](#start-a-binding-only-with-trigger-fire) missing a required input is not reported, because `trigger fire --inputs` may supply it. A timer whose config file is gone or invalid fails every tick, so check reports it with the scheduler command that removes the job by hand. These bindings are listed under `bindings`, each with its `timer` (the installed job's definition file, or null), and each file with `on` that does not read under `unread`, with why and the command that fixes it; the command exits nonzero when any binding has a problem or any file does not read. Check starts nothing and changes no binding. A check with no problems does not mean a stage will start: `directoryExists` and `counts` say whether `ARCHON_HOME/triggers` exists and how many run-ended, run-failed and asks-settled bindings it holds, and stderr says in one line when there are none. That case exits 0; pass `--require-bindings` when this install relies on bindings to start its next stages, and the check fails instead.

After an engine update, also preview each pack you apply: `archon pack bindings <pack> --repo <host/owner/name> --run-as <user-id> --apply --dry-run`, with the same `--host`, `--cwd` and `--out` your apply uses. A dry run needs `--run-as`; `archon trigger whoami` prints your user ID. `trigger check` does not read `--out`; the dry run lists every file and event binding the apply would add, replace, rewrite or remove, those you edited and it would keep, and refuses, naming the fields, a hand-written event binding that differs from the pack's ([`pack bindings --apply`](/reference/cli/#pack-bindings)).

A run that is still running when you update Archon hands off through the installed version when it ends ([after an update](#start-a-stage-when-a-run-on-an-item-ends)). A start a run's end or settled asks caused follows its trigger file while it waits. Its receipt records the revision of the file it was written from, `binding` and `on` together, and each drain of its host compares that with the file registered now under the start's `sourceInstanceId` and host:

- Same revision: the start runs as it was prepared. A queued start whose workflow changed but whose file did not runs as prepared too.
- Another revision, or none recorded (a start recorded before this release holds a revision of `binding` alone, so it is rebuilt once): a start not yet prepared is rebuilt from the file, with its inputs mapped again from what its run recorded and its checkout hand-off kept. A run-ended file that now reads an input the ended workflow does not declare refuses the start (`inputs_unmapped`), as the run's end would have. A queued one leaves its queue, is prepared again the same way, and goes to the back of its queue. A [retry](/reference/cli/#trigger) is the exception: it starts only the binding as it was refused, so it is refused instead, pending or queued, and so it is when its file is removed.
- The file no longer binds the run's end or settlement, no longer selects a linked item it started, or maps an input that does not resolve: the start is refused on its item, as any [start refused before launch](#start-a-stage-when-a-run-on-an-item-ends) is, and `archon trigger inspect` shows why.
- The start's own file does not read, or two files register its source on its host: the start waits unprepared, a queued one out of its queue, and the drain names the file.
- No file registers the start's source on its host, and the host is one this install drains ([its trigger host, adopted ids and `fileHostIds`](#the-installs-trigger-host), which keeps a host after the last file naming it is removed): the binding was removed, so the start is refused on its item with that reason, which attention and `archon trigger inspect` show. Its [retry](/reference/cli/#trigger) starts it only once the binding is registered again unchanged; otherwise start the stage by hand. A start of any other host, including one released from `fileHostIds`, runs as it is, since this install cannot tell a removed file from one it never had. A file that is not JSON, or names no `sourceInstanceId` or no `binding.hostId`, may be any start's file, so a start with no file waits beside it as above, and the drain names that file. Files that name another source, readable or not, never change what happens to a start.

Re-registering bindings needs no hold. The [install hold](#hold-all-new-starts-on-an-install) is still the way to update when nothing must start during the update. Fire-only, schedule, webhook and label starts keep the binding their receipt froze.

Use `archon trigger list` to find recent native or webhook receipts, then inspect a receipt or resource-start request by its UUID:

```bash
archon trigger inspect 1f3be5de-4e63-4da2-b352-20d95ba83b37
```

Remove future firings with the same configuration file:

```bash
archon trigger schedule remove --config /Users/alice/.archon/triggers/repository-refresh.json
```

Removing a schedule does not cancel work that Archon already accepted. To change its interval or startup behavior, or to record a changed `PATH`, remove the existing job before installing again. A schedule installed before Archon recorded `PATH` needs the same remove and install once; until then its runs cannot find tools outside launchd's default `PATH`. A macOS schedule installed before Archon wrote its output to a log needs it once too, and until then `status` cannot say when it last ran. So does a schedule an earlier version installed from a source checkout when its project's root `.env` names `ARCHON_HOME`, `PATH` or a GitHub App key: until then its job exits at start, because Bun loads that file into it.

### Scheduling limits

No scheduler runs while the computer is powered off, and Archon does not promise replay of missed intervals. `runAtLoad` requests one invocation when the job loads; it is not a missed-run queue. No platform starts a scheduler invocation while the previous one is still running. That invocation is `trigger fire`, which ends once it has handed its start to a background executor, so a workflow still running when the next tick comes does not stop that tick: the new start follows the binding's [overlap policy](#choose-a-resource-capacity-and-overlap-policy). The [wake job](/reference/cli/#wake-timers) uses the same rule the other way: its invocation is a `workflow wake --watch` that does not end, so the scheduler starts it again only after it exits, within the job's interval: 5 seconds by default, or a minute on Windows.

On macOS, the LaunchAgent runs in the current user's GUI login domain. The user must be logged in, and logout ends that launchd session. `StartInterval` behavior during sleep is native launchd behavior and differs across macOS releases.

On Linux, the timer runs in the user's systemd manager, which runs while the user has a session. To keep it running without one, enable lingering with `loginctl enable-linger`. A host without a reachable user manager, such as a container or WSL without systemd, has no timer to install.

On Windows, the task runs as the logged-on user, so it runs only while that user is logged on, and keeps access to the Credential Manager that `gh` and Git Credential Manager use. The task runs the job headless on a separate desktop, so neither the tick nor anything its run starts (agents, consoles, a browser) should open a window on your screen. This is not yet confirmed on a real Windows desktop; until it is, expect that a window may still appear. Nothing on that desktop can be seen, so a run that waits for a prompt, such as an expired Git Credential Manager login, waits unseen until it ends. Later ticks still fire, and their starts follow the binding's capacity and overlap policy: one may run alongside the waiting run when a slot is free, and on a full resource `overlap: queue` queues it while `skip` drops it. Log in once from your own session to clear the prompt. A timer installed by an Archon that opened a console window at each run keeps doing so until you remove it and install it again. Task Scheduler repeats a task every whole number of minutes from 1 minute to 31 days, so `intervalSeconds` must be a multiple of 60 in that range.

For plain schedules, use the trigger workflow to read the current source state when it runs. To report identified items from an external system, use the [polling recipe](#poll-a-system-that-cannot-send-webhooks). Do not depend on one invocation for every wall-clock interval.

## Start at a clock time

A trigger file with `clock` starts its workflow at times of day. It needs no job of its own: Archon's own waker starts it. Create `weekday-report.json` outside the triggers directory:

```json
{
  "version": 1,
  "sourceInstanceId": "weekday-report",
  "binding": {
    "bindingId": "weekday-report",
    "bindingRevision": null,
    "hostId": "build-host-1",
    "runAsUserId": "0a1b2c3d4e5f",
    "resource": "weekday-report",
    "overlap": "queue",
    "launch": {
      "cwd": "/Users/alice/work/widgets",
      "workflowName": "weekday-report",
      "inputs": {},
      "isolation": { "kind": "default" }
    }
  },
  "clock": {
    "at": "08:00",
    "days": "weekdays",
    "timeZone": "Europe/Stockholm",
    "input": "scheduled_for"
  }
}
```

`archon trigger whoami` prints your `hostId` (under `triggerHost`) and `runAsUserId`. Then add the file, which prints the next time, and check it:

```bash
archon trigger add weekday-report.json
archon trigger check
```

- `at` is a time as `"HH:MM"`, or a list of them: `["07:00", "13:30"]`.
- `days` is `"daily"`, `"weekdays"` (Monday to Friday), a list of weekdays such as `["monday", "thursday"]`, or one day of the month: `{ "monthDay": 1 }` to `28`, or `{ "monthDay": "last" }`.
- `timeZone` is an IANA name such as `Europe/Stockholm` or `UTC`. An offset such as `+01:00` is refused, because it would ignore the clock changes.
- `input` is optional. It names an input the workflow declares, which receives the time the start is for, such as `2026-12-29T08:00:00+01:00`.

`clock` stands with none of `schedule`, `on`, `item` and `order`. Everything in `binding` works as in any trigger file: `overlap`, capacity and [holds](#hold-all-new-starts-on-an-install) apply to a clock start as to any other.

**What must run.** `archon serve`, also with `--no-wake`, or [`archon workflow wake`](/reference/cli/#workflow-wake): the job `archon workflow wake schedule install` installs, a `--watch` of your own, or a one-shot wake you schedule, which starts what is due when it runs. A running watch or server starts a time within seconds. With several of them running, also on several hosts that share one database, each time starts once, as long as the files name the same `sourceInstanceId` and the same `timeZone`. `archon serve` starts only the rules on the hosts it drains, [the install's trigger host](#the-installs-trigger-host) and its adopted IDs; the wake starts every rule in the directory.

**A missed time starts once, late.** When nothing ran at 08:00, the first pass afterwards starts it. When several times passed, only the last one starts. There is no limit on how late, so a workflow for which the time matters takes `input`, compares it with the time now and decides.

**A new or changed rule starts nothing for a time already past.** A rule counts from its file's last change: adding, replacing, editing or moving the file, and also a changed owner or permission. So a time that was missed and not yet started is dropped when you change the file, and a home restored from a backup starts nothing from before the restore. `trigger add` leaves a file that already holds the same text as it is, so a container can add its files at every start.

**When the clocks change.** A time the clocks skip starts when they change: 02:30 on that night starts at 03:00. A time that comes twice starts once, the first time.

**Is it alive?** [`archon event list`](/reference/cli/#event) shows each rule's next and last time with the zone, and when the last start was recorded. A time that has no start five minutes later is listed in `archon workflow attention` as `overdue_clock`, with the command that helps. Nobody is told while the machine is off.

An Archon from before `clock` reads such a file as fire-only, starts nothing for it and warns in `archon trigger check`.

## Drive the same commands from another scheduler

Use this on a host with no scheduler `schedule install` supports, or when you prefer your own. `schedule install` on such a host prints the exact command to schedule by hand. Configure the scheduler to run the same one-shot command with an absolute executable path, an absolute config path, the configured working directory, `ARCHON_HOME`, and a `PATH` that contains the tools your workflows run, such as `bun`, `uv`, `gh`, and provider CLIs:

```text
/opt/archon/bin/archon trigger fire --binding /home/alice/.archon/triggers/repository-refresh.json
```

A running server already drains its trigger host. Without a running server, schedule a cold drain for a host that receives webhook starts but has no timer binding:

```text
/opt/archon/bin/archon trigger drain --host build-host-1
```

The host scheduler owns login, sleep, wake, missed-time, and credential-loading behavior. Test the real scheduled task under its configured user before relying on unattended execution.

## Start a binding only with `trigger fire`

A binding file without `schedule`, `clock` or `on` is fire-only: no clock or run starts it. A workflow node, a script or an operator starts it with `archon trigger fire --binding <file>`, and the start goes through the same receipt, resource admission, capacity, overlap policy and deduplication as a scheduled one. Use it for a workflow that other runs start, such as a follow-up a run requests when it finishes. A fire from inside a node records the requesting run on the receipt (see [preparation and retained records](#preparation-and-retained-records)).

```json
{
  "version": 1,
  "sourceInstanceId": "widgets-follow-up",
  "binding": {
    "bindingId": "widgets-follow-up",
    "bindingRevision": null,
    "hostId": "alice-macbook",
    "runAsUserId": "2a568f73-e217-40ca-b17d-a784d19fd43a",
    "resource": "github:acme/widgets:follow-up",
    "overlap": "queue",
    "launch": {
      "cwd": "/Users/alice/Projects/widgets",
      "workflowName": "follow-up",
      "inputs": {},
      "isolation": { "kind": "default" }
    }
  }
}
```

A pack's fire-only binding can also take orders: with `order` in its file, registered in `ARCHON_HOME/triggers/`, [`archon item order --url <issue-url>`](/reference/cli/#item-order) finds it by the URL's repository, makes the item key and the inputs, and fires it. The start and its receipt are the ones `trigger fire` with those inputs records, and an item already in work is refused.

`archon trigger schedule install` refuses a fire-only binding, because it has no timer to install. A `schedule` that is present must be complete: a file with an empty or partial `schedule` is invalid, not fire-only.

### When a node starts other work

A node that runs `archon trigger fire`, or starts other work through the CLI, can fail for two reasons that its error does not name.

**`archon` on `PATH` is another install.** The node fails with `Unknown command: trigger`, or another unknown command or flag, while the same command works in your terminal. On the host, agent shells, bash nodes and script nodes find an `archon` shim for the running install first on their `PATH` (see [workflow host integration](/reference/forge/#workflow-host-integration-and-audit)). A shell that does not get it, such as a Codex agent's shell or a process whose startup files reorder `PATH`, finds `archon` on its own `PATH`, and a scheduled run has the `PATH` recorded when its schedule was [installed](#configure-a-native-schedule), so an older global install, such as an `archon.exe` from an earlier Windows setup, can come before the install running the workflow. Name the install's own CLI instead:

1. In a `runtime: bun` script, call `trigger.fire` from [`archon:script`](/guides/script-nodes/#the-script-api). It already uses the running install's CLI.
2. Anywhere else, run the argv in `ARCHON_CLI_COMMAND` (see [workflow host integration](/reference/forge/#workflow-host-integration-and-audit)). In a bash node with `jq`: `cli=(); while IFS= read -r arg; do cli+=("$arg"); done < <(jq -r '.[]' <<<"$ARCHON_CLI_COMMAND"); "${cli[@]}" trigger fire --binding <file>`.
3. Otherwise, name the CLI by absolute path.

A container execution receives no `ARCHON_CLI_COMMAND`, so start the work from a node that runs on the host.

**The node's run has no GitHub identity.** This applies only with [per-user GitHub identity](/adapters/github-app-setup/#step-8-optional-enable-per-user-github-identity) on, to a run whose user has not connected a token. Archon scrubs GitHub credentials from that run's nodes, and a CLI a node starts inherits the scrub: Archon's env files do not restore it inside a run, and the forge credential lookup reports an empty `GH_TOKEN` as missing rather than asking `gh` for the host's login. The node's own `gh` and git commands stay scrubbed.

The work a node fires does not use the calling run's credential. The fire reads the remote (default-branch detection, the item's landing branch, the base branch its definitions come from) with the binding's `runAsUserId` credential. The process that executes the started run carries that user's credential too, so the git Archon runs before the first node (the landing check, worktree fetches, submodules), the forge check and the nodes all use it, for `gh` and for git over HTTPS to the GitHub host (`https://github.com`, or the Enterprise Server `GITHUB_URL` names). So only the run-as user needs a token, connected with [`archon auth github`](/reference/cli/#auth-github). [`archon trigger whoami`](#find-your-run-as-user-id) prints the user for your CLI identity.

When the run-as user has no token, the fire and the started run are scrubbed as well, and nothing falls back to the calling process's or the host's login. A fired start that reads its definitions or pack settings from the base branch of a private repository over HTTPS fails before admission with `Cannot read <ref>, the base branch this run reads from: ...`, or `Cannot read the base branch for this run: ...` when the base is detected from the remote. The refusal says that the run-as user has no usable GitHub connection, names the step (`archon auth github`, or the Web UI Settings page) and ends with git's own reason. A started run whose landing check or worktree fetch cannot read the remote says the same in its error. The user to connect is the run-as user, who may not be the one who fired the binding. A workflow that declares forge needs is refused before admission with `credential environment GH_TOKEN or GITHUB_TOKEN is empty`, and others fail at their first GitHub command that needs authentication. A public repository still fetches anonymously, and SSH remotes still use the host's SSH keys. `ARCHON_ALLOW_ORG_GITHUB_TOKEN_FALLBACK=true` is not a fix for one node; it lets every unconnected user's run on the install use the shared token.

### Choose the config and models for one fire

A fire can decide, for the starts it creates, what a lane would otherwise bake into the binding file. `--config <file>` gives those starts a [run config layer](/reference/cli/#per-run-config-files), which outranks the config the item carries exactly as `workflow run --config` does; `--model <tier|@alias>=<spec>`, repeatable, rebinds a tier or one of your aliases for them. A fire with neither behaves as before: the config the item carries, else the binding's `launch.configSource`. The fire records that layer as the item's run config, so a later start on the same item with no flag runs on it too; a `--model` rebinding is that fire's starts alone, and no later one picks it up. To change the config of items in flight without starting anything, use [`workflow config`](/reference/cli/#workflow-config).

```bash
# one heavier round on an item, without touching the lane's binding file
archon trigger fire --binding build-queue.json --item issue-42 \
  --model large=requesty/anthropic-claude-sonnet \
  --config /srv/archon/one-off-config.yaml
```

Both are read when the fire runs, so a bad path or a malformed `name=spec` fails the fire instead of the start it would have recorded a moment later, and both are recorded with the start: `trigger inspect` shows them, and `trigger execute` or a retry of that start uses them without repeating the flags. Nothing about them reaches the binding file or the pack, and a webhook source plugin cannot set them — a plugin's binding is a template for many starts, not a lever on one. A later start without flags may still inherit the config layer through the item, as the paragraph above says, because it is recorded on the run the fire started.

## Put a start on the item its event names

A binding can declare which field of its start's event names the [item](/reference/cli/#items) the run is on, so a run that an event starts belongs to the issue or pull request the event is about. `item` holds the `field` and an optional fixed `prefix`; the key is the prefix followed by the field's value, with a number written in decimal. There is no expression: the engine reads one field and gives the key no other meaning.

In a fire-only file, `item` sits beside `binding`, and `field` is a key of the fire's event inputs, from `--inputs` or `--input`:

```json
{
  "version": 1,
  "sourceInstanceId": "widgets-build-round",
  "binding": { "bindingId": "widgets-build-round", "...": "as in the fire-only file above" },
  "item": { "field": "number", "prefix": "issue-" }
}
```

`archon trigger fire --binding widgets-build-round.json --inputs inputs.json` with `{"number": 42}` in `inputs.json` starts a run on item `issue-42`. The fired start's item is chosen in this order:

1. `--item <key>`, or no item with `--no-item`, when the fire passes it. The mapping is not read.
2. The binding's `item` mapping. A run that fires the binding while on another item still starts on the mapped item.
3. The item of the run that fired it, as [items](/reference/cli/#items) describe.

A fire whose event inputs lack the field, or hold it empty or as anything but text or a number, is refused before anything is recorded or started, and the error names the binding and the field. A redelivery of a recorded `--delivery-id` keeps the item of its first acceptance.

A GitHub source plugin binding declares `item` beside `inputMapping`, and `field` is one of the plugin's event fields, checked against the selector's event kind when the binding loads:

```json
"item": { "field": "subject.number", "prefix": "issue-" }
```

Two events about the same issue start runs on the same item. An event whose field is unavailable rejects that binding, and its receipt records the binding as `rejected` with the reason (`Item: field 'subject.number' is missing`); other bindings the event matches still start, each on its own mapped item or on none.

A timer file refuses `item`, since a tick is about no item, and so does a run-ended file, whose start is on the ended run's item. Items need the database store and a [registered project](/reference/cli/#items): on the file store, a start whose binding maps an item is refused before a run starts.

## Land an item's runs on its own branch

A chain of stages on one item (order, plan, build, land) is cut from the project's base branch unless the item says otherwise. Record the branch the item's change lands on, and every stage a trigger file starts on the item works in a worktree cut from that branch, with `$BASE_BRANCH` set to it, so the change it proposes targets that branch:

```bash
archon landing record --project acme/widgets --item WO-12 --branch feat/checkout-redesign --from origin/main
archon link record --project acme/widgets --item issue-42 --kind part_of --to WO-12
archon link record --project acme/widgets --item issue-43 --kind part_of --to WO-12
```

`--from` creates `feat/checkout-redesign` on the project's remote from that remote's `main` before recording it. The example assumes the remote is `origin`; with `worktree.remote: upstream`, name `upstream/main`, the tracking branch of the remote that is fetched. A branch the remote already has is left as it is. Leave `--from` out to record a branch that exists, or one you will create later. `issue-42` and `issue-43` record no branch of their own, so their stages take the branch of the item they are part of. Their changes land together on `feat/checkout-redesign`, can be tested there as a whole, and the work order lands once on the base. A stage run on `WO-12` itself also targets `feat/checkout-redesign`; start the final landing onto the base with `--base <base>`, or on another item.

A start takes its base in this order, highest first:

1. The base an operator names for one start: `--base` on `workflow run`, or `base` on `runStart` (`POST /api/run/start`, chat, the console).
2. The item's own landing branch.
3. The landing branch of an item it is `part_of` through an active link, nearest first. Two items at the same distance with different branches refuse the start, naming both.
4. The binding's `launch.isolation.baseOverride`. A trigger file's value is the same for every item the file starts, so the item's branch outranks it.
5. `worktree.baseBranch`, the project's stored default branch, then the remote's HEAD, as in [base branch precedence](/reference/cli/#base-branch-precedence).

Preparation reads the branch from the remote and records it on the start. When the start runs and the item still records that branch, the start takes it without reading the remote again. When the item records another branch by then, the branch is read again as the binding's run-as user, so a start that waited in the queue takes the branch the item records then, and one whose definitions were read from the old branch is refused. So is a start whose item no longer has the landing branch its definitions were read from, or one on the project's default branch when that changed. The refusal names what starts it again: `archon workflow restart` starts it on the base it takes now, and a start on a pull request's head is started again from its binding.

A recorded branch the item still names is not looked up on the remote again. The commit the start runs at, and whether the start survives the branch being deleted from the remote, depend on what it checks out:

- **A new task branch** is cut from the commit the definitions were read at.
- **A new task branch with `launch.isolation.fromBranch`** is cut from `fromBranch`.
- **A task branch that already exists**, named by `launch.isolation.branch`, runs at its own commit, not the one the definitions were read at. A worktree the branch already has is used as it is. A new worktree checks the branch out, first moved forward to the remote's copy when that is ahead. If `fromBranch` is set too, a start that needs a new worktree fails.
- **A pull request's head** (`checkout: "pr-head"`) runs at the head commit preparation read.
- **Another run's checkout** (`checkout: "ended-run"`, `"asking-run"` or `"waiting-run"`) runs at the commit that run ended on.

In the first three cases, creating a worktree needs the commit the definitions were read at. The landing branch is fetched only when the project's clone does not have that commit, so a deleted branch fails the start only then. Three kinds of start always fetch the landing branch when they create a worktree, and fail if it was deleted: one on a pull request's head, one of a workflow with `mutates_checkout: false` on another run's checkout, and one whose binding sets `launch.discoveryCwd`. With `discoveryCwd` the definitions come from that directory, all but the [pack settings](/reference/workflow-language/#pack-settings), so a new task branch without `fromBranch` is cut from the landing branch as fetched then.

A run already started keeps the base it recorded. A stage that takes another run's checkout (`checkout: "ended-run"` or `"asking-run"`) keeps that checkout and reports the branch as `$BASE_BRANCH`. A stage whose binding sets `launch.isolation` to `in-place` cannot be cut from the branch, so on an item with a landing branch it fails as `launch_failed` before its first node; use `default` or `worktree` isolation. A branch the project's remote does not have when it is read fails the start as `launch_failed` before its first node, with a message naming the branch, the remote, the item it came from and the `archon landing record --from` command that creates it; run that, or record another branch. Nothing falls back to the base branch. `archon workflow runs --item <key>` shows the branch and where it came from. Recording again replaces the branch.

## Start a stage when a run on an item ends

A trigger file with `on.runEnded` starts its binding when a run of a named workflow completes with a named outcome on an [item](/reference/cli/#items). It is how one stage hands an item to the next with no node that fires anything: the hand-off is a file the deployment owns, the engine reads it at the moment a run completes, and the start goes through the same receipt, preparation, admission, capacity, overlap and queue order as any binding start.

The file lives in `ARCHON_HOME/triggers/` (`~/.archon/triggers/` by default), for example as `~/.archon/triggers/build-after-plan.json`. Write it somewhere else first, for example as `build-after-plan.json`, and add it with `archon trigger add` as shown below the example, never by saving it there directly:

```json
{
  "version": 1,
  "sourceInstanceId": "build-after-plan",
  "binding": {
    "bindingId": "build",
    "bindingRevision": null,
    "hostId": "alice-macbook",
    "runAsUserId": "2a568f73-e217-40ca-b17d-a784d19fd43a",
    "resource": "build",
    "overlap": "queue",
    "launch": {
      "cwd": "/Users/alice/Projects/widgets",
      "workflowName": "build",
      "inputs": {},
      "isolation": { "kind": "default" }
    }
  },
  "on": {
    "runEnded": {
      "workflowName": "plan",
      "outcome": "planned",
      "inputs": {
        "plan": { "result": "/plan" },
        "issue": { "input": "issue" }
      }
    }
  }
}
```

A workflow pack can declare this hand-off as a [`run_ended:` binding](/reference/workflow-language/#pack-bindings); [`archon pack bindings`](/reference/cli/#pack-bindings) writes it, checked, to its `--out` directory for one repository; `archon trigger add` registers it, and `pack bindings --apply` registers all of the pack's hand-offs, except one you removed, and removes the files of bindings a pack update dropped, except one you edited, which it keeps and names.

```bash
archon trigger add build-after-plan.json
```

`trigger add` copies the file into `ARCHON_HOME/triggers/` under a `.tmp` name and then renames it to its own name, replacing a file of that name. Every process that completes a run reads each `*.json` there, and a file that is not complete JSON fails that run, in any project on the install. The engine reads only names ending in `.json`, so a run that completes during the copy sees the old file or the whole new one, never part of one. To change a registered file, edit a copy elsewhere and add it again; do not edit it in place. `trigger add` does not check what the file says: run `archon trigger check` after it. A file that is completely written but invalid still fails the run that reads it.

Every process that completes a run reads each `*.json` file in that directory that has `on`, at each completion, so a new file applies to the next run that ends, and removing it with `archon trigger remove <binding-id>` turns the binding off; starts it already made keep running. Archon reads these files only from the install's home, never from a repository. Bindings do not belong in workflow YAML. `archon trigger check` lists every run-ended binding that is active and checks it against the workflows of the project it launches in.

A binding starts once for an ended run that meets all of these:

- The run is on an item. A `workflow:` child is created with no item, so a parent that runs two stages as children never starts a third from one child's outcome.
- Its workflow is `workflowName`, matched exactly.
- It completed with `outcome`: a value of the outcome the workflow declares in [`returns: { node, outcome }`](/reference/workflow-language/), or `succeeded` or `failed` for a boolean outcome. A failed or cancelled run starts nothing; it only frees its resource. A run whose `returns:` node did not complete, for example because a `when:` skipped it, completes with no outcome and starts nothing. The command that ended it prints that, `archon workflow runs --item <key> --json` shows its `outcome` as `null`, and `archon workflow get <run-id>` shows which node was skipped.
- The binding's `launch.cwd` is in the item's project. A run of a workflow with the same name in another project never starts it. A `launch.cwd` that does not exist is in no project, so the binding is skipped; `archon trigger check` reports it.

Two files that bind the same outcome of the same workflow to the same stage in one project each write their own receipt, so the stage starts once per file on the item. A binding that starts the workflow that ended starts it again each time a run completes with that outcome, a loop the file's author owns; to repeat work inside one run, use a [`loop:` node](/reference/workflow-language/) instead. `archon trigger check` reports both.

The started run is on the same item. `inputs` maps each input of the started workflow to data from the ended run, and nothing else:

- `{ "result": "<JSON Pointer>" }` reads the ended run's result with an RFC 6901 pointer. The result is the value `archon workflow get <run-id> --json` shows at `terminal_record.returns.value`, the same value a `result_of` input reads: the `output_format` value of its `returns:` node, or an untyped node's text as a string, and nothing when that text passed the output cap. `""` passes the whole result. It pins the result of the run whose end started the stage; a stage that declares a [`result_of` input](/reference/workflow-language/#reading-an-earlier-runs-result) instead reads the latest completed run's result when it starts, with no mapping.
- `{ "input": "<name>" }` passes one of the ended run's own inputs, so a stage can hand on what it was given, such as the item's text or a policy path. An input the run was not given passes nothing.
- `{ "item": "answers" }` passes every decision on the item, the answers to waits in its runs, the answers from every stage that left asks there and the rulings that stand, as [an asks-settled binding passes them](#start-a-stage-again-when-its-asks-are-answered). Use it when a stage started after the answers must know everything decided on the item, not only what the run that ended was given.

The values are resolved when the run completes and frozen into the start's receipt, where `archon trigger inspect` shows them, until the trigger file changes while the start waits ([check bindings after an update](#check-bindings-after-an-update)). As with other event inputs, they reach only a workflow that declares them under `inputs:`.

A result pointer that names nothing in the result starts nothing. The run still completes, because its own work succeeded, but the command that ended it prints that the next stage was not started, naming the file and the pointer, and `archon trigger list` shows the receipt as `unmatched` with the same `reason`. `archon trigger check` cannot catch this: whether a pointer resolves depends on what the run returned. The receipt is the end's one hand-off, so fixing the file does not start the owed stage, and [`archon trigger retry`](/reference/cli/#trigger) refuses once the file changed, since it starts only the binding as it was refused. Fix the file, then start the stage by hand with the inputs the binding should have passed, written to a JSON file:

```bash
archon trigger fire --binding ~/.archon/triggers/build-after-plan.json --item <key> --inputs inputs.json
```

A broken binding refuses only its own starts. Nothing about a binding is checked before a run starts: every run and hand start on the install is admitted whatever the trigger files say, so one stale or broken file cannot stop work in other projects or on other stages. A binding whose end matches but whose start cannot be made is refused for that start alone: one that reads an input the ended workflow does not declare is refused at the hand-off with `inputs_unmapped`, and one whose started workflow does not exist, or would refuse the binding's inputs, or for a binding with [`checkout: "ended-run"`](#work-in-the-checkout-the-ended-run-left) pins `worktree.enabled: false`, is refused when its start is prepared. It never runs against another workflow. The refusal is recorded on the run whose end caused it, so the item is listed as `stopped` with `refused` ([below](#when-nothing-follows-a-run)), and it is listed as its own `refused_start` naming that run ([below](#when-nothing-follows-a-run)). Both carry `binding`, the file that made the start, why, and the same `fix` that `archon trigger check` prints for it, for a binding that maps an input that names nothing or names a workflow its project does not have. A start that `archon trigger fire --binding <file>` fired names that file: the fire stores it with the start's receipt, so whichever process prepares the start names it, and a replayed delivery names the file of its first fire. For a file that is not a registration (any file other than a `.json` file in `ARCHON_HOME/triggers`, the files `trigger remove` reaches), such as a timer's config, the `fix` is to fix that file and fire it again, never `trigger remove`, which would reach a registration of the same binding id. A binding whose outcome the ended workflow does not declare matches no end and starts nothing. `archon trigger check` reports all of these before any run reaches them, each with the `fix` that removes the binding (`archon trigger remove <binding-id>`, or for a pack's file the `archon pack bindings --apply` that brings its set in step), and also a `launch.cwd` that does not exist, a binding that starts the workflow that ended, and two files that start the same stage.

A trigger file that does not read (it cannot be opened, is not JSON, has an invalid `on`, or shares its `sourceInstanceId` with another file with `on`) fails nothing and starts nothing; every other file still reads. A run whose end it may bind, because it names that run's workflow as a run-ended or asks-settled file or names none that can be read, completes, also when it completes with no outcome, with the starts of the other bindings and records on its stop that its hand-off may be incomplete (`handOffIncomplete`, [below](#when-nothing-follows-a-run)), naming the file, why and the command that fixes it. Once the file is fixed, `archon trigger retry --ref stopped:<run-id>` hands the run's end on to it ([below](#when-nothing-follows-a-run)). `archon trigger check` lists every such file under `unread`, and `archon workflow attention` lists them as one `unread_trigger_files` item for the install until each is fixed or removed. A run still fails, naming why, when the triggers directory itself cannot be listed; fix it, then run `archon workflow resume --run <run-id>`.

The start is written in the same database transaction that completes the run, so it exists exactly when the end does. A run completes once, so its end causes each start once. Right after the commit, the CLI process that ended the run prepares the starts its own completion wrote, each on the host its binding names, and spawns each admitted run's executor, as `trigger fire` does for its receipt. A hand `archon workflow run` needs no trigger host for the next stage to start.

A run keeps the Archon it started on, so a run that ends after you update Archon would prepare its next start with code older than the pack on disk. It does not. When the installed Archon is no longer the one the ending process loaded (a new commit in a source checkout, or a replaced or removed binary), that process prepares nothing. Its starts stay pending, and it starts `archon trigger drain --host <hostId>` from the installed Archon in the background, once for each host its starts name or this install serves, so the next stage is prepared by current code with no watcher running. The drain's output goes to `ARCHON_HOME/logs/run-end-drain-<run-id>.log`. If that drain cannot start, for example because a Homebrew upgrade removed the binary the run started from, the starts wait as pending bindings for their host's next drain. A preparation that fails in a process that sees the installed Archon change, such as a `workflow wake --watch` pass on the old version, also leaves its start pending instead of rejecting it.

Then that process drains every host this install serves, so a start queued behind the slot, checkout or item the run released is admitted whoever started the run. The hosts an install serves are [its trigger host](#the-installs-trigger-host) and the IDs it adopted, and every host its trigger files in `ARCHON_HOME/triggers` have named (`binding.hostId`, in a file of any form) or an event binding of a source with `observe` has, kept in `fileHostIds` after the file is removed. This holds for any CLI process that ends a run, such as `workflow run`, `workflow cancel`, `workflow abandon` or `workflow answer`. The one addition is a `trigger execute --host <hostId>` process: a drain of `<hostId>` handed it its run, so its run end also drains `<hostId>`, which keeps the queue of a timer whose config lives outside the triggers directory moving. A host named only by work in a shared database is another machine's: its own drain admits its work, and `archon workflow attention` lists each start queued there as `undrained_start`. Each pass of [`archon workflow wake`](/reference/cli/#workflow-wake) drains the same hosts, so a start whose admitting process died is admitted at the watcher's next pass. A drain of a host that fails leaves its starts waiting for the next drain; while any wait, `archon workflow attention` lists the host as `drain_failed` in every project's list, with the failure, which names the action when something must be acted on first, and `archon trigger drain --host <host>` to drain it again, until a drain of it does not fail. A host with a queued start whose launch does not read is listed once, as that start's `unreadable_start`, which carries the failure and names `archon trigger withdraw --request <id>` and then the drain. `archon trigger drain --host <host>` on a failing host exits 1 and prints the cause it recorded. A trigger file that does not read is reported by name, and the other hosts still drain.

A run the server ends, one started from the Web UI, chat, a webhook or the server's own trigger host, has no such step. A start on the server's trigger host, [the install's](#the-installs-trigger-host), begins on the server's loop, within about five seconds. A start on any other host of this install is admitted at the next CLI run end or `workflow wake` pass. On a host this install does not drain, or when no watcher runs, it waits as a pending binding until that host drains: run `archon trigger drain --host <hostId>` there, or schedule it. A binding whose feeding stage runs on the server should name the server's host.

If the process dies after the commit, what is left depends on how far it got:

- **Before the start was admitted**, the start waits as a pending binding until the next drain of its host: another CLI run ending on this install, the next `archon workflow wake` pass, a `trigger fire`, `archon trigger drain --host <hostId>` or the server's loop. `archon workflow runs --item <key>` lists it under the item's starts waiting to start, with what will drain it. That drain starts exactly one run.
- **After the start was admitted and before its executor was spawned**, the start's run exists as `pending` and holds its slot, but no process runs it. No drain retries it. `archon workflow runs --item <key>` shows a start as starting, with no command, once its executor answers as the run's owner. It shows a start as not started, with the command that runs it, only when nothing can be running it: the process that handed it over recorded that the hand-off started nothing (a Windows run's job broker that refused the start before spawning its executor counts), or the process it recorded handing it to no longer exists on this host. Every other start, such as one whose executor is still booting, one handed to another host or user, one whose hand-off was never recorded, or one a Windows run's job broker started or whose relay broke off, since the broker does not report the executor's process, reads as one this process cannot confirm, pointing to `archon trigger inspect`. `archon trigger list` lists each under its receipt's `awaitingExecution`, with the same `state`. Check it with `archon trigger inspect <request-id>`, then run it once with `archon trigger execute <request-id> --host <hostId>`. A second `trigger execute` of the same request is refused.

While a start waits it has no run yet. `archon workflow runs --item <key>` lists it under the item's starts waiting to start (`queued` in `--json`), with its request id, resource and how many queued starts of that resource and host are ahead of it, or, with none ahead, that it is next for a free slot, and the host that drains it, with what will drain it: the next run end or wake pass on this install, or, for a host this install does not drain, that host's own drain; `archon trigger withdraw --request <request-id>` withdraws it. A start not yet prepared (`held` in `--json`) is listed the same way, by its receipt, and withdrawn by it. Withdrawn starts are listed apart (`withdrawn` in `--json`) and do not count toward where the item stands. A queued start that waits behind another run of its workflow on the item names that run ([below](#one-run-of-a-workflow-per-item)). A start its binding's `overlap: skip` refused is listed under the item's refused starts (`skipped` in `--json`).

`archon workflow runs --item <key> --json` lists the item's runs in the order they started, each with an `awaitingExecution` (above, `null` unless its start is admitted and not yet running; otherwise `{requestId, hostId, state, executor}`, where `state` is `starting`, `unowned` or `unknown` and `executor` is the process the start was recorded as handed to, `{host, pid, uid}`, or null), a `heldBehind` (`null` unless it is a start waiting behind another run of its workflow on the item) and a `cause`: `{"kind": "run_ended", "runId", "sourceInstanceId"}` for a start a run's end caused, where `sourceInstanceId` is the trigger file's, `{"kind": "asks_settled", "runId"}` for one the settling of a run's asks caused ([below](#start-a-stage-again-when-its-asks-are-answered)), `{"kind": "run_fired", "runId", "node"}` for one a node fired, `{"kind": "restart", "runId"}` for one [`archon workflow restart`](/reference/cli/#workflow-restart) made, where `runId` is the run it restarts, `{"kind": "receipt", "receiptId", "sourceInstanceId"}` for any other trigger, or `null` for a start by hand. The receipt records the ended run as its `sourceActor` (`{"source": "archon-run-ended", "id": <run id>, "display": <outcome>}`) and, for a binding without [`linked`](#start-a-stage-on-an-item-when-the-items-it-links-to-end), uses the ended run's ID as its delivery ID. Start times on SQLite have one-second resolution; runs that start in the same second are listed in the order they were written.

Run-ended bindings need the database store, as items do. With `store: files`, `archon trigger check` refuses any run-ended file, and such a file never fires: the file store refuses every run on an item, and a run with no item causes nothing.

### When nothing follows a run

A run on an item that leaves no [ask](#start-a-stage-again-when-its-asks-are-answered) and no wait, and whose outcome does not end the item (below), stops it, also when it completed with no outcome at all. The engine records the stop in the write that completes the run, and `archon workflow attention` lists the item as `stopped`, with the stage, the outcome it ended in and the summary the workflow declares in [`returns.summary`](/reference/workflow-language/#workflow-signature-inputs-returns-and-inputs). The item takes no answer. It stays listed until another step starts on the item, in whatever status; a step started by hand on the item closes it, and so does a step a binding starts from the run's outcome. Any step start on the item, whatever caused it, holds the stop back while it waits to be prepared or in its resource's queue, so a stage that follows the run never shows a stop in between. A stop that names a refused start on the item is the exception while that refusal still stands: each refusal is held by its own standing (below), and a start still waiting to be prepared does not hold it, so the stop stays listed until that start is queued or its step starts. So does anything else on the item that still moves it, whichever run it came from: an open ask or wait, or another step that is pending, running or paused. The item then stands `waiting`, `queued` or `running`, and the stop shows once the last of these closes with nothing after it. A run of an [observing](#runs-that-observe-an-item) workflow is not a step and closes nothing: when the only stage a run's end started observes the item, the stop shows once that stage's run exists. A binding with [`linked`](#start-a-stage-on-an-item-when-the-items-it-links-to-end) starts on other items and holds nothing back here. Deleting that later run does not reopen it: the delete records on the item that a run moved it on, and the stop itself is kept. An item nothing more will happen on is ended with [`archon item end`](/reference/cli/#item-end), which closes it without a run. An item whose change [merged](/reference/cli/#item-merge-record) is done: once the merge is recorded, it is not listed as stopped, even when a run on it fails or stops after the merge. An item that depends on another through an active `depends_on` [link](/reference/cli/#link) waits on it while that item is open (no merge recorded and no end that holds and, for a work order, a member still open): a run that completed or was cancelled and stopped it is not listed, and `archon workflow runs --item <key>` prints `Depends on:` with each item and its state. A step pending, running or paused on an item it depends on holds the stop back the same way, merged or not: that run's end can start the item's next stage through a [`linked`](#start-a-stage-on-an-item-when-the-items-it-links-to-end) binding, and a landing run records the merge before its end records that start. Once each of them is merged, ended or done with no step of it live, or the link is ended, the stop is listed again unless a step has started on the item since. Nothing is recorded and no timer runs. This holds for a stop that names a refused start or a start limit too: the item waits on the open item first, as its standing says. A failed run is listed either way. An item that other items are `part_of` through an active link goes on in them, and a stop of its own that names no refused start or limit is not listed either.

A run that left asks or waits recorded no stop when it completed: they were its next step. Once every one of them has closed and nothing started from their close, nothing moves the item, and it is listed as `stopped` the same way, naming that run, with no summary. That is the case when the asks were answered or withdrawn and no [asks-settled binding](#start-a-stage-again-when-its-asks-are-answered) matched, or when the waits were withdrawn. The attention read derives this each time from the item's runs, asks, waits and starts, so a start their close caused holds the stop back while it waits to be prepared or queued, and an ask, a wait or a step from another run on the item holds it back while it is open, as above. A top-level run that was cancelled or abandoned stops its item too: `archon workflow cancel`, `archon workflow abandon`, their item forms, the workflow's own `cancel:` node and a start refused before its claim all end the run, and none of them decides anything about the item. It is listed as `stopped` with `cancelled: true` and closes the same ways. Only an end says nothing more happens on an item: [`archon item end`](/reference/cli/#item-end), or an outcome the workflow lists in `returns.ends`. A completed run that recorded no stop and left no ask or wait, which only a run from a build before stops were recorded can be, stops nothing.

A run whose end does start a binding also stops its item when that start is refused: at its [start limit](#limit-how-often-a-stage-starts-on-an-item), or before launch. Before launch means at the hand-off, when the run's checkout cannot be handed on, an input the binding maps names nothing or the items it links to cannot be read, or in preparation. `refused` lists each start refused before launch, one entry per binding, beside a start limit's `limit` when there is one: its `receiptId` and `bindingId`, the `workflow` it was for, `refusedAt`, and a `reason`: `checkout_refused`, `inputs_unmapped` or `link_refused` at the hand-off; `no_default_provider` when providers are installed but none is the default; `no_provider_installed` when no AI provider is installed; `container_unavailable` when the start runs a folder project in a [container](/guides/container-isolation/) and this host cannot reach Docker or lacks the runner image; `file_setting_missing` when a [`file: true` pack setting](/reference/workflow-language/#pack-settings) the workflow reads names no file, with `fileSetting` naming the `setting`, the `path` checked and the value's `origin` (`supplied`, `project`, `workflow_default` or `pack_default`), and `settingsFile`, the settings file and the commit or checkout it was read from, when the start read the base branch; otherwise the preparation stage that failed (`run_as_user_failed`, `run_configuration_failed` or `launch_preparation_failed`). The latest `refusedAt` is the item's `pausedAt`. A start refused because its binding itself cannot start, one mapping an input that names nothing or naming a workflow its project does not have, also has `binding`: the `file` that made the start, the `reason`, and the `fix` that `archon trigger check` prints for it. The text names each one, gives the binding's file, reason and fix, `archon ai default <provider>` for a missing default, `archon provider add <claude|codex|pi>` when no provider is installed, the setting, path and fix for a missing file, `archon trigger inspect <receipt-id>`, which shows the refusal, and, for each start that recorded what it would have made, `archon trigger retry --receipt <receipt-id> --binding <binding-id>` with the condition it holds under: a retry starts it again only while its trigger file is unchanged since the refusal. A start refused because an input the binding maps names nothing (`inputs_unmapped`) recorded none, so its text says the retry does not apply and names what works instead: fix what the refusal names, then start the stage by hand or let its cause happen again. Mapping the same run again would refuse again. Fix the file, then start the stage by hand, or run the ended workflow again. A foreground `archon workflow run` whose end caused the refused start prints it under its result, and still exits 0: the run itself completed. `archon workflow get <run-id>` prints it too, for a run that `trigger fire` started detached. The same holds for an [asks-settled binding](#start-a-stage-again-when-its-asks-are-answered) whose start is refused, including after a stage that declares no outcome. A refused start, at its limit or before launch, is recorded on the causing run even when that run also left asks or waits. While an ask is open, the item lists the ask, and it is `stopped` once the ask closes and nothing has started on it since. An open wait holds the stop back the same way, whatever it names: the item waits, as its standing says. Until the wait closes, the refusal shows on the run: `archon workflow get <run-id>` prints it, and the item read (`archon workflow runs --item <key>`) carries it on the run under `stopRecord`, as `refused`, or `limit` for a start limit, and prints it under the run. Both are the run's record and keep it after a later step moves the item on, such as a hand-started stage; an accepted retry or grant takes its refusal off. Only the attention `stopped` item says whether a refusal still stops the item, and a retry or grant the record names is checked again when it runs. The stop shows with it once the wait closes with nothing after it. The text says how many of the starts the run's end caused were refused, never that nothing started, since a sibling start may have. It is recorded there too when the start was on a linked item (`linked`). A linked start refused before launch is listed on the linked item as well, as a `refused_start` naming the causing run (below), and a work order whose members go on stands `stopped` for it; a linked start refused at its limit belongs to the linked item's own limit and leaves such an order at rest. Nothing retries the start by itself. Once the cause is fixed, [`archon trigger retry --receipt <receipt-id>`](/reference/cli/#trigger) starts it again as its binding would: from the recorded cause and the trigger file, which must not have changed since, with the inputs it mapped when it was refused (mapped again only for a linked item that held no link yet, `link_refused`, or a refusal older than this release that recorded none) and, for a start that recorded no checkout hand-off, the source run's checkout read again. It writes a new receipt linked to the refused one, takes the refused one off the stop, at its limit or before launch, and prepares that start alone; while the cause remains it is refused again with the current reason, which the stop then shows. Each refused binding is retried once. A run whose end a trigger file that does not read may have bound records the stop too, whatever else it left, unless its outcome ends the item, and so does the settlement of its asks: `handOffIncomplete` lists each such file with its `file`, `reason` and `fix`, since a start the run should have caused may be missing. Fix the file, then run [`archon trigger retry --ref stopped:<run-id>`](/reference/cli/#trigger), the ref attention lists the stop under. It hands the run's end on to the listed files as they read now, exactly as the hand-off would have: the run's outcome, result and inputs for a run-ended file, and the settled asks for an asks-settled one, with the same receipts, keyed by the run, and the same start path. Only the listed files are read; the files that read at completion, or for an asks-settled file when the asks settled, already had their chance. A binding added to a listed file since the run ended starts too, since that is what the hand-off would do today, and the result names every start it made and every binding it refused, which becomes an ordinary refused start on the stop that `--receipt` retries. It runs once per run and file: each file it hands on leaves `handOffIncomplete`, and a second retry is refused as `not_incomplete`. A file that still does not read is refused with its current reason and fix, and an asks-settled file whose asks are still open waits for their settlement, which hands the set on to it and takes it off the stop; either way nothing starts. When another stage did start on the item, the stop is no longer its newest step and does not show; the item read (`archon workflow runs --item <key>`) still carries `handOffIncomplete` on the run, and the `unread_trigger_files` item names the file for the install. Only the database store records this stop. A refused start with no causing run, such as the first start on a new item or a label start, is listed as `refused_start` instead (below), and so is one whose causing run was deleted, since the stop went with it. So is a refused start whose causing run is no longer its item's newest step, such as when a healthy binding of the same end started its stage: the stop would not show it, so `refused_start` names the causing run in `causedBy`, and the stage the healthy binding started does not close it. A start whose binding itself cannot start (`binding`) is listed as `refused_start` naming its causing run from the start, so it shows as the same kind whether or not a sibling started.

A top-level step on an item that failed also stops it while it is the item's newest step: nothing restarts a failed run by itself. A step that failed at launch, before its first node, is the exception: it is listed as [`run_failed`](/getting-started/operate/) whatever the item's state, a merge included, and only its restart, resume or abandon closes it — except a `checkout_handoff` launch failure whose hand-off source run ended before the item's recorded merge, which leaves attention once the merge is recorded — so a later stage on the item does not hide a check that never ran. Nothing records this; the attention read derives it each time. The item is listed as `stopped` with `failed`: `error`, why the run failed as `archon workflow get` shows it (the first failed node's error, or the run's own error). Its text gives [`archon workflow restart --run <run-id>`](/reference/cli/#workflow-restart), which starts the run again from its record, and `archon workflow run --workflow <workflow> --project <project> --supersedes <run-id>`, to pass other inputs. A run that failed with stop reason [`checkout_off_branch`](/guides/worktrees/#a-run-ends-on-its-own-branch), whose record a resume accepts, carries `failed.resumeAfterFix: true`, and its text leads with `archon workflow resume --run <run-id>` after the fix its error names, with the restart second: a resume continues in its worktree with its completed nodes, a restart starts over without them. Any later step on the item closes it, the restart included; a run of an [observing](#runs-that-observe-an-item) workflow does not. A failed run with a scheduled resume is not listed, since it moves on by itself, and neither is a child run. A cancelled top-level run is listed as described above. A run that failed with stop reason [`outcome_unknown`](/reference/workflow-language/#a-failure-whose-outcome-is-unknown) is the exception: it is listed also as a child run or with no item, its `failed.outcomeUnknown` names the nodes to check, its text gives `archon workflow resume --run <run-id>` and `archon workflow abandon --run <run-id>` instead of the restart, and only resuming or abandoning it closes it.

A [restart](/reference/cli/#workflow-restart) of a stopped step that is refused, in preparation or at admission, shows on that step's stop, whether the step completed, was cancelled or failed, so the item is listed once: `refused` holds it with `bindingId` `restart`, the text says the restart was refused and why, with `archon trigger inspect <receipt-id>`, and the stop is `restartable`, offering `archon workflow restart --run <run-id>` once (for a failed run, the restart its text already gives). Each restart of the run takes its earlier refused restarts off the stop as it is accepted, so the stop names only the latest; an admitted restart starts a step on the item, which closes the stop. A refused restart of a run on an item listed as `run_failed`, or of a step a later step moved past, has no stop of its own to show on: it is listed as `refused_start` with `restartOf` (below), or on the item's listed stop as any other refused start is. A refused restart of a run on no item, such as one started by hand or by a schedule, is listed nowhere in attention, and the run's `run_failed` entry does not change. `archon trigger inspect <receipt-id>` shows the refusal, and the restart's own response says why it was refused, unless it had answered that the restart waits. A start a failed step's failure caused through a run-failed binding, refused before launch or at its limit, shows on that step's stop the same way, as a run's end's does on a completed run's.

A start that no run caused, made by a fire, a schedule, a webhook or a label, or whose causing run was deleted, can be refused the same ways, and so can a linked start a run on another item caused: at its limit, or in preparation. The refusing write records why on the binding (its reason code, with a limit's standing, the file setting it is about, who held its checkout, the binding's own report when it cannot start, or, for a refusal at a bare preparation stage, what failed as `problem`, or, for an event rejected before its start was recorded, the source's reason as `problem`, each with secrets masked and cut to its first 2,000 characters, with a note of the full length), and while the start is its item's newest step, `archon workflow attention` lists it as `refused_start`, with the binding, the workflow, the item key, the `reason` (a code above, with `fileSetting` for `file_setting_missing`, `checkoutHeld` for a `checkout_refused` start whose checkout was [promised to another start](#choose-a-resource-capacity-and-overlap-policy), `start_limit` with `limit`, or `binding`, `{ file, reason, fix }`, for a binding that cannot start), `causedBy` (`{ runId, workflow }`) for a linked start refused before launch, or one on the causing run's own item once a later step moved that item on or whose binding cannot start, while its causing run is still recorded (a linked start refused at its limit has none), `restartOf` (the run) for an [`archon workflow restart`](/reference/cli/#workflow-restart) its preparation refused that no stop of that run shows (a run on an item listed as `run_failed`, or one a later step moved past), whose text offers that restart again rather than a trigger retry (each restart of a run replaces its earlier refused restart, so a run restarted and refused several times is listed once, as its newest refusal), `retryable`, true when the refusal recorded the start it would have made, which every refusal here does except an event rejected before its start was recorded (`rejected_by_source`), `route` on such a rejection, the way its source brings the event back (`{ kind: "redeliver", deliveryId }` for a GitHub delivery, `{ kind: "resend", messageId }` for a Standard Webhooks message, `{ kind: "readd_label", label }` for an observed label add), and what to do: start a step on the item, or let the binding start it again, and when `retryable`, [`archon trigger retry --receipt <receipt-id>`](/reference/cli/#trigger) once its cause is fixed (a missing default provider, a missing file setting, a held checkout). A start refused at its used limit is offered an admin's `archon trigger retry --receipt <receipt-id> --binding <binding-id> --grant` instead, which starts it once more past the limit. While its item's last step is listed as `stopped`, attention shows such a start on that stop instead of as its own `refused_start`, whatever its reason, so the item is one entry: the stop's `refusedStarts` holds it with the same fields, and its text gives the same reason, fix and retry (the `--grant` retry for one refused at its limit). A refusal the stop already records in `refused` or `limit` is not repeated there. It is listed on its own once no stop of its item is. For a start no run caused, the retry starts the start exactly as it was recorded, with its binding revision, run-as user, limit and inputs, and admission and preparation judge it again; it reads no trigger file, so after a fix to the binding itself, fire the binding again to run its current definition. For such a rejection, the text says the retry does not apply, since Archon keeps none of the event's content, and names the route that works for its source: fix what the refusal names, then redeliver the GitHub delivery by its id from the webhook's Recent Deliveries, resend the Standard Webhooks message under its id from the sender, or, for an observed label, remove the label and add it again, since each add is its own event. A fix to a binding's file applies on the running watcher's next pass; a redelivery before that is refused again with the old reason. A redelivery of that delivery evaluates again only the bindings rejected before their start was recorded, through their current mapping: each starts once, as a receipt that retries the refusal, or is refused again with the current reason, which then takes the old refusal's place in attention. Every other binding of the delivery, one it started or one refused for another reason, stays a replay, and so does a second redelivery after the one that started it. A linked start's listing on its own item is separate from the stop on the run that caused it: closing that stop, by a later step on the causing run's item, leaves this one listed, since the linked item still has not started. Work the refusal did not see closes it: a step started on the item after it, even in the same second, such as a hand start or the same binding starting a step later, or a resume of a run it saw. The refusal records the runs on its item when it is written and compares run identities, never times. A step started by the same receipt, or by the same engine event (a sibling binding of the run end, run failure or settled asks that caused it), is no answer to it, and neither is a run, or a start under the binding, of a workflow that [observes](#runs-that-observe-an-item) the item. While work on the item is active or waiting (a live step, a queued start, an open ask or wait, a live or queued run of the refused stage's own workflow, one that observes the item included, or an item it depends on through `depends_on` that is open or has a step pending, running or paused, merged or not), the refusal is left out, and it is listed again if that work ends without moving the item on. A start still waiting to be prepared does not hold it: which project its checkout is in is read from the filesystem, so the refusal stays listed until that start is queued or its step starts. An [end](/reference/cli/#item-end) that holds on the item hides it, whether the refusal came before or after the end; an end that cannot be read hides nothing. The step or resume that opens the end usually closes the refusal too, but a step started by the same receipt or engine event opens the end without answering the refusal, which is then listed again. A run's stop that names several refused starts shows each by its own standing: one held or moved on leaves the stop while the others stay, and the stop is left out only when none still stops the item. A refusal an older binary recorded has no runs recorded; it is read by the rule that binary listed it by, so a step started on the item after it was written closes it. An event rejected before its start was recorded records its reason too, `rejected_by_source`, with the source's reason as `problem`, which its text shows: by its source while mapping it (its item, an input, its wake or the pull request's head), or while its wake was resolved (a `launch.cwd` in no registered project, or an open wait on more than one item). When the binding mapped the event's item before it refused, the refusal is listed on that item, in the project of the binding's `launch.cwd` (with no project when that checkout is in none), and names its workflow; when it could not map one (a Standard Webhooks binding maps none), it has no item to be listed on and `archon trigger list` shows it: a later event of its binding is no answer to it, so it is not listed per binding as below. A label add that a binding rejects is recorded once, as a receipt under the add's delivery, as a webhook delivery's refusal is, rather than reported again on every pass.

A start that names no item can be refused before launch too: a schedule or `archon trigger fire` binding of a workflow that runs on an item with no item mapped (`item_missing`), a binding whose inputs are missing (`inputs_missing`) or whose workflow is unknown (`workflow_unknown`), or any reason above other than `rejected_by_source`. It has no item to stand on, so `archon workflow attention` lists it per binding, in the project of the binding's `launch.cwd` (or of its causing run), with no `item` and `itemKey` null: only the binding's newest start is listed, while it is refused. A binding refused on every tick shows once, as its latest refusal. Any later start of that binding replaces it, whatever event or tick made it: refused again, that refusal is listed in its place; prepared, nothing is listed. A retry is such a later start. An event the source rejects while mapping it is not: it leaves the binding's listed refusal in place. For a webhook binding, that means a later message clears the entry of an earlier one; `archon trigger list` still shows the earlier receipt, and `archon trigger retry --receipt <receipt-id>` starts it. So once the cause is fixed, let the binding start again, or, when `retryable`, run `archon trigger retry --receipt <receipt-id>`. There is no end to offer, since there is no item. When nobody wants the start any more, withdraw it: `archon trigger withdraw --request <receipt-id> --binding <binding-id>`, which its text gives, takes the entry off the list and starts nothing. Removing the binding does not clear the entry. A refused `archon workflow run` that names no item is not listed per binding: each is listed by itself, only when its caller had been answered before the refusal, such as a start that waited under a [hold](/reference/cli/#hold), and until it is retried or withdrawn. One refused while its caller waited for the answer, or while the command still followed it, is not listed: the command printed the reason. A refused restart that names no item is not listed.

An outcome after which the item is done, such as a landed or dropped change, is not a stop: it is an end. List it in [`returns.ends`](/reference/workflow-language/#workflow-signature-inputs-returns-and-inputs) and a run that ends in it records an end on the item, as [`archon item end`](/reference/cli/#item-end) does, `via engine`, naming the workflow, the outcome and its summary. The end sees the steps up to that run, so a step started on the item after it opens the end and its own stop shows. While the end holds, `archon workflow attention` leaves out the asks and waits still open on the item: they stay open, settle nothing, and show again if a newer step opens the item. The item leaves `archon workflow attention`, and `archon workflow runs --item <key>` shows the end. Every other outcome that leaves no ask or wait stops the item, whatever it is called, until a step moves it on.

#### Runs that observe an item

A workflow whose runs act on an item without being steps of it, such as an advice stage, a shadow judgment, a drain or a check after a merge, declares [`observes: true`](/reference/workflow-language/#workflow-fields). Its runs never stop or end the item, and the rules above read past them to the item's last step, except that a live or queued run of a refused stage's own workflow holds that refused start (above): a stopped item stays listed while an observing run runs and after it completes or fails, an ended item stays ended, and a start of an observing workflow queued on an ended item does not open it. An observing run that fails is listed by itself, as [`run_failed`](/getting-started/operate/), and the item stays where it was. A start not yet prepared (waiting for its host's drain, or kept by the [install hold](#hold-all-new-starts-on-an-install)) has no role until preparation records one: it holds back the stop of the run that caused it, and it opens an end only once it is prepared and queued as a step, or its run exists.

`archon trigger check` lists, under `stops`, each outcome after which an item would stop: an outcome of a workflow a binding names (ended, asking, or started by any binding, including a fire-only file or an installed timer) that is not in its `returns.ends` and that no run-ended file in the project without problems binds to a step on the item itself (a file that starts an observing workflow starts no step), of a workflow that does not declare `observes: true`. A workflow that declares `returns.asks` or `returns.waits` stops its item only when a run leaves none; the entry's `unless` names which. It is a report, not a problem: it does not change the exit status. `archon validate workflows` warns for the same outcomes of every step workflow, read against the bindings its pack declares; a workflow outside a pack has none, so each outcome it does not end the item with is reported.

### See how a pack's stages connect

`archon pack graph <pack> --json`, or `GET /api/packs/{pack}/graph?codebaseId=<id>`, reads a pack's stages and the arrows between them for one project: a run that ended with an outcome, or the settling of the asks a run left. A drawing, a console view or an agent can build from it alone. A pack with stages `plan`, `build` and `ship`, whose `.pack/pack.yaml` declares `build-after-plan` and `ship-after-build`, with only the first file copied into the triggers directory:

```json
{
  "pack": "factory",
  "loaded": [{ "source": "project", "key": "factory", "dir": "/home/alice/acme/widgets/.archon/workflows/factory" }],
  "otherCopies": [],
  "stages": [
    {
      "name": "plan",
      "returns": "decide",
      "outcome": {
        "field": "outcome",
        "form": "enum",
        "values": [
          { "value": "planned", "startsNothing": false, "ends": false, "stops": false },
          { "value": "blocked", "startsNothing": true, "ends": false, "stops": true }
        ]
      },
      "observes": false,
      "asks": true,
      "waits": false,
      "nodes": [
        { "id": "read", "kind": "prompt", "dependsOn": [], "loopGroup": null, "blocks": [], "fanOut": null },
        { "id": "decide", "kind": "prompt", "dependsOn": ["read"], "loopGroup": null, "blocks": [], "fanOut": null }
      ]
    },
    {
      "name": "build",
      "returns": "verdict",
      "outcome": {
        "field": "outcome",
        "form": "enum",
        "values": [
          { "value": "built", "startsNothing": true, "ends": false, "stops": true },
          { "value": "stuck", "startsNothing": true, "ends": false, "stops": true }
        ]
      },
      "observes": false,
      "asks": false,
      "waits": false,
      "nodes": [
        { "id": "rounds", "kind": "loop_group", "dependsOn": [], "loopGroup": null, "blocks": [], "fanOut": null },
        { "id": "rounds.implement", "kind": "prompt", "dependsOn": [], "loopGroup": "rounds", "blocks": [], "fanOut": null },
        {
          "id": "rounds.review__check",
          "kind": "prompt",
          "dependsOn": ["rounds.implement"],
          "loopGroup": "rounds",
          "blocks": [{ "include": "rounds.review", "workflow": "review-block" }],
          "fanOut": null
        },
        { "id": "verdict", "kind": "bash", "dependsOn": ["rounds"], "loopGroup": null, "blocks": [], "fanOut": null }
      ]
    },
    { "name": "ship", "returns": null, "outcome": null, "observes": false, "asks": false, "waits": false, "nodes": [] }
  ],
  "arrows": [
    {
      "from": { "stage": "plan", "outcome": "planned" },
      "to": "build",
      "linked": null,
      "active": true,
      "declared": { "binding": "build-after-plan", "problems": [] },
      "installed": {
        "file": "/home/alice/.archon/triggers/factory-acme-widgets-build-after-plan-planned-1c9e0a7b33f2.json",
        "sourceInstanceId": "factory-acme-widgets-build-after-plan-planned-1c9e0a7b33f2",
        "problems": []
      }
    },
    {
      "from": { "stage": "build", "outcome": "built" },
      "to": "ship",
      "linked": null,
      "active": false,
      "declared": { "binding": "ship-after-build", "problems": [] },
      "installed": null
    }
  ],
  "fanOutBlocks": [],
  "discoveryErrors": []
}
```

- A stage is a workflow of the pack. Its `outcome` is what its [`returns:`](/reference/workflow-language/) declares, read through an `include:` when the returns node is in an included block; a boolean outcome lists `succeeded` and `failed`.
- `nodes` are the stage's nodes after includes are expanded, under the ids its runs record (`<include>__<id>`); `blocks` names the include each came from, outermost first. A node's `kind` says what it does, such as `bash`, `script`, `prompt`, `command`, `wait` or `cancel`, from the closed list the API declares as `WorkflowNodeKind`; `GET /api/workflows` serves the same `kind` on each of a workflow's nodes. A `loop_group` is a node, and its body follows it: each body node has `loopGroup` set to the group's id, and its `id` and `dependsOn` are the step names its runs are recorded under (`<group>.<id>`, composing across nested groups, as in `rounds.review__check`). A body's included blocks are named the same way (`rounds.review`). An `include:` with `fan_out:` is one `compose_fan_out` node, because its width is known only at run time; its `fanOut.workflow` names its body in `fanOutBlocks`, which lists each such body's nodes once, including bodies a body fans out to.
- An arrow's `linked` is the binding's [`linked`](#start-a-stage-on-an-item-when-the-items-it-links-to-end), with its `items` when it names them, or `null` when the stage starts on the ended run's own item. Its `entries` maps each input of the started stage that reads the started item's [own entry](#name-the-linked-items-that-start) to that entry pointer, for example `{ "brief": "/brief" }`, and is `{}` when none does. An active arrow shows the installed file's `entries`, an inactive one the declaration's. A declared arrow is active only through a file with the same `kind`, `holder` and `items`; `entries`, like any input mapping, does not part them.
- An arrow is `active` when a trigger file launches it in this project. A declared arrow with no file is reported with `active: false`, not left out. `to` may be a workflow outside the pack. An active arrow's `installed.problems` is what `archon trigger check` reports for its file: when it is not empty, the arrow's own starts are refused (or, for an outcome its stage does not declare, never made) until the file is fixed, and every other arrow and run goes on. A file whose `launch.cwd` no longer exists is in no project, so the end of a run never starts it; it is shown with that problem because which project it was meant for cannot be known.
- A declared binding that names a workflow which is not a stage as the pack loaded keeps the name as written, and its `declared.problems` says so. When that stage failed to load, its load error is in `discoveryErrors`; the rest of the graph is still read.
- An arrow from an [asks-settled binding](#start-a-stage-again-when-its-asks-are-answered) has `from: { "stage", "settled" }` in place of `outcome`, where `settled` is the binding's `answered`, `withdrawn` or `any`, and `option` when the binding names one ([options](#start-a-different-stage-for-each-option)); a pack binding that lists several options is one arrow per option. It starts nothing for an outcome, so it does not change `startsNothing`.
- `waits` says the stage declares `returns.waits`, as `asks` says it declares `returns.asks`.
- `startsNothing` marks an outcome no active arrow without problems leaves, and `ends` one the stage lists in [`returns.ends`](/reference/workflow-language/#workflow-signature-inputs-returns-and-inputs): a run that ends in it ends its item. `stops` marks an outcome after which a run on an item that leaves no ask or wait [stops the item](#when-nothing-follows-a-run), which `archon workflow attention` lists: no active arrow without problems starts a step on the item itself from it (a `linked` arrow starts on other items, and an arrow to a stage that declares `observes: true` starts no step), it does not end the item, and its stage does not declare `observes`. On a stage with `asks` or `waits` it stops the item only when a run leaves none. A stage's `observes` says it declares `observes: true`.
- `discoveryErrors` lists every workflow that failed to load from the source the pack was read from. A stage that failed is missing from `stages`, so a non-empty list means the graph may be incomplete.
- `unreadTriggerFiles` lists each trigger file with `on` that does not read and may be about the pack (it names one of the pack's workflows, or none that can be read), as `{ file, reason, fix }`. Such a file draws no arrow and starts nothing, so a non-empty list means `arrows` may be incomplete.
- `loaded` is the copy of the pack the graph was read from, `{ source, key, dir }`, and `otherCopies` every other copy of the same pack in reach under another key, such as an installed `acme.factory` beside a project `factory`. Asking for that key reads that copy. `dir` is `null` for a bundled pack a compiled binary reads from its embedded bytes.
- When the pack's workflows are not in the checkout, pass `--workflow-source <dir>` (`workflowSource=` on the API), the directory a binding's `launch.discoveryCwd` names. It may be [the pack's own folder](/reference/cli/#a-pack-folder-as-the-source). The arrows are still those of the checkout's project.

To draw one item's path, read `archon workflow runs --item <key> --json` (or `GET /api/items`): each run's `workflow` is a stage, its `outcome` the value it ended with, and a `run_ended` cause names the run whose end started it (`runId`) and the arrow (`sourceInstanceId`, the arrow's `installed.sourceInstanceId`).

### Work in the checkout the ended run left

By default the started run gets a fresh worktree cut from the base branch. With `"checkout": "ended-run"` in `on.runEnded`, it works on the ended run's branch at the commit that run ended on, so stages that must see the same checkout can be separate runs: build, then a check on the built commit, then build again on the same branch when the check sends it back. Each round is a run on the item, so `archon workflow runs --item <key>` shows how many times it went back, and each stage takes its own resource slot.

The binding's `launch.isolation` must be `{ "kind": "default" }`; the engine picks the checkout. The started workflow decides how it gets it:

- A workflow that changes its checkout (the default) continues in the ended run's worktree, on its branch. If that worktree is gone and the branch survives, the branch is checked out again in a new worktree. Admission keys the start by the branch, so it waits for or is skipped behind another run on that branch by its overlap policy, as with an explicit `branch`.
- A workflow with `mutates_checkout: false` gets a worktree of its own on a new branch cut at the ended run's commit. Checks run beside each other, and none of them is on the build's branch. When such a run ends, a binding with `checkout: "ended-run"` on its outcome hands on the branch and commit it was given, not its own branch.

A run that changes its checkout must [end on its own branch](/guides/worktrees/#a-run-ends-on-its-own-branch): one that leaves its worktree on another branch fails with `checkout_off_branch`, and nothing it would hand on starts. The next start's hand-off still refuses a checkout off its branch, or one that cannot be read, as `checkout_refused`.

This loop uses three bindings in `ARCHON_HOME/triggers/`, each added with `archon trigger add`. `check` declares `mutates_checkout: false` and completes with `pass` or `return`:

```json
{ "version": 1, "sourceInstanceId": "check-after-build",
  "binding": { "bindingId": "check", "bindingRevision": null, "hostId": "alice-macbook",
    "runAsUserId": "2a568f73-e217-40ca-b17d-a784d19fd43a", "resource": "check", "overlap": "queue",
    "launch": { "cwd": "/Users/alice/Projects/widgets", "workflowName": "check", "inputs": {},
      "isolation": { "kind": "default" } } },
  "on": { "runEnded": { "workflowName": "build", "outcome": "built", "checkout": "ended-run" } } }
```

```json
{ "version": 1, "sourceInstanceId": "build-after-return",
  "binding": { "bindingId": "build", "bindingRevision": null, "hostId": "alice-macbook",
    "runAsUserId": "2a568f73-e217-40ca-b17d-a784d19fd43a", "resource": "build", "overlap": "queue",
    "launch": { "cwd": "/Users/alice/Projects/widgets", "workflowName": "build", "inputs": {},
      "isolation": { "kind": "default" } } },
  "on": { "runEnded": { "workflowName": "check", "outcome": "return", "checkout": "ended-run" } } }
```

```json
{ "version": 1, "sourceInstanceId": "land-after-pass",
  "binding": { "bindingId": "land", "bindingRevision": null, "hostId": "alice-macbook",
    "runAsUserId": "2a568f73-e217-40ca-b17d-a784d19fd43a", "resource": "land", "overlap": "queue",
    "launch": { "cwd": "/Users/alice/Projects/widgets", "workflowName": "land", "inputs": {},
      "isolation": { "kind": "default" } } },
  "on": { "runEnded": { "workflowName": "check", "outcome": "pass", "checkout": "ended-run" } } }
```

The first `build` runs as usual, in a worktree on a new branch. Each later `build` works in that same worktree, sees every commit the builds before it made, and adds to them. Each `check` reads the commit the build before it ended on. `land` runs on the branch once a check passes. To pass inputs as well, add `inputs` beside `checkout`.

The branch and commit are read when the run completes and recorded on the start's receipt, where `archon trigger inspect` shows them as `checkoutFrom`. A run whose worktree its end hands to a stage keeps that worktree: its terminal record says `retained` with reason `in_use`, where it would otherwise have been removed. Nothing removes it automatically after that. `archon isolation cleanup` and the scheduled sweep keep it while the stage waits, still being prepared or queued for its resource, and report why, for example `start request <id> handed this checkout by run <id> is queued`. `archon trigger withdraw --request <request-id>` withdraws a queued start. Cleanup can remove the worktree once no run uses it and no start waits for it: the stage has run, or was withdrawn, skipped or refused.

A start never falls back to a fresh checkout of the base branch. It is refused instead:

- **The ended run left no branch**: it ran in place (with `--no-worktree`, or in a folder project), its worktree is gone, or its worktree is on another branch or a detached HEAD. The command that ended the run prints that the next stage was not started, and `archon trigger list` shows the receipt as `unmatched` with a `reason` that begins `Checkout:` and names the run and the path. When its worktree is only on another branch, put it back on its branch and run [`archon trigger retry --receipt <receipt-id>`](/reference/cli/#trigger), which starts the stage on that checkout. Otherwise, run the ended workflow again on the item in a worktree; its end starts the stage. If its branch survives, `archon workflow run --workflow <workflow> --project <project> --adopt <run-id> --item <key>` continues that branch instead of starting a new one.
- **The branch moved after the ended run's commit**, or is gone. The started run fails before its first node with `launch_failed`, and `archon workflow get <run-id>` shows the branch, the commit it is at and the commit the run ended on. So when two checks of one commit both return it, the second build start is refused once the first build has committed.
- **The project is a folder project, or the started workflow pins `worktree.enabled: false`.** Preparation fails; `archon trigger inspect` shows it. `archon trigger check` reports a binding whose ended or started workflow pins `worktree.enabled: false`; a folder project is only known when a start is prepared.

`archon trigger fire` refuses a file with `checkout`, because a fire has no ended run to take the checkout from. To start such a stage by hand on a run's checkout, run `archon workflow run --workflow <workflow> --project <project> --adopt <run-id> --item <key>`, naming the run whose worktree or branch holds the work. After a read-only check, that is not the check: its own branch and worktree are throwaway, and adopting it is refused once they are cleaned up. Adopt the run the check was given, `metadata.checkout_handoff.runId` in `archon workflow get <check-run-id> --json`. Adoption does not check the commit: it continues the branch as it is now.

A worktree separates checkouts; it is not a sandbox. A check with `mutates_checkout: false` is not on the build's branch, but nothing stops its commands from writing to the repository. The commit check above is what refuses a build on a branch something else moved.

An older Archon binary that prepares one of these starts reads only the branch in `launch.isolation`: it runs the stage on that branch with no commit check and no read-only copy, or fails when it cannot check the branch out. It never uses the base branch.

## Start a stage when a run on an item fails

A trigger file with `on.runFailed` starts its binding when a top-level run of a named workflow fails on an item, on that item. It is how a deployment reacts to a failure, by starting a stage that diagnoses it, reports it or repairs it, without polling. The file is written and added like a [run-ended file](#start-a-stage-when-a-run-on-an-item-ends), with `on.runFailed` in place of `on.runEnded`:

```json
"on": {
  "runFailed": {
    "workflowName": "build",
    "inputs": { "issue": { "item": "key" }, "plan": { "input": "plan" } }
  }
}
```

- `workflowName` is the workflow whose failure starts the binding.
- `inputs` maps the started workflow's inputs from the failed run: `{ "input": "<name>" }` for one of its own inputs, `{ "item": "key" }` for its item's key, or `{ "item": "answers" }` for every decision on the item ([as an asks-settled binding passes them](#start-a-stage-again-when-its-asks-are-answered)). A failed run has no result, so `{ "result": … }` is refused.
- `checkout: "ended-run"` starts the stage in the checkout the failed run left, as for a [run-ended file](#work-in-the-checkout-the-ended-run-left).

The engine writes the start in the same write that fails the run, so it exists exactly when the failure does. Each failure is its own start: a run that is resumed and fails again starts the binding again, and a replayed write never starts it twice. Only a run whose nodes ran starts it. A run that fails at launch, or with an [unknown outcome](/reference/workflow-language/#a-failure-whose-outcome-is-unknown), starts nothing: nothing ran, or what ran must be checked first. A run on no item, or a child run, starts nothing either; [attention](/getting-started/operate/) lists a failed run on no item. When a run-failed file cannot be read at the failure, the run still fails, and its error says no stage started and why. `workflow runs --item` shows the started run's cause as `after run <id> failed`. `archon trigger check` lists the file under `runFailed`; a pack does not declare this form, so the pack graph shows no arrow for it.

## Start a stage on an item when the items it links to end

A run-ended binding with `linked` starts its stage on the items the ended run's item is [linked](/reference/cli/#link) to, instead of on that item. With it, a work order can start its own stage as its members finish, and an item that depends on another can start when that one finishes, with no operator watching. It is the same binding as above, read at the same moment, through the same receipt, preparation, admission, capacity, overlap and queue order, and written in the same transaction that completes the run.

```json
"on": {
  "runEnded": {
    "workflowName": "review",
    "outcome": "approved",
    "linked": { "kind": "part_of", "holder": "to" },
    "inputs": {
      "member": { "item": "key" },
      "verdict": { "result": "/verdict" }
    }
  }
}
```

- `kind` is the link kind to follow: `depends_on`, `part_of` or `duplicate_of`. The engine gives the kind no meaning; the file says which kind matters.
- `holder` is the end of the link the started item is on. The ended run's item is on the other end. A link reads from `from` to `to`, so members that are `part_of` an order (`archon link record --project <p> --item m1 --kind part_of --to order-3`) start the order with `holder: "to"`, and an item that `depends_on` another (`--item issue-42 --kind depends_on --to issue-17`) starts when `issue-17` ends with `holder: "from"`.

Without `items` ([below](#name-the-linked-items-that-start)), the stage starts on every holder each time one of its linked items ends `workflowName` with `outcome`: an order of three members starts its stage three times. The engine does not count: the stage judges whether its item is ready, for example by reading the item's links and their runs with [`item()`](/reference/workflow-language/#reading-the-item-a-run-belongs-to) or `archon workflow runs --item`, and ends early when it is not. That is also what lets an order proceed when one member was declined, or weigh what each member returned. `inputs` maps from the run that ended as above, plus `{ "item": "key" }`, the key of the item whose run ended. A linked file cannot map `{ "item": "answers" }`: those answers belong to the item whose run ended, not to the holder the stage starts on, so the file is refused. The started stage reads its own item's answers with `archon workflow runs --item`.

Only links active when the run completes count: a link ended before then causes nothing, and an item with no active link of the kind never starts by this binding. A failed or cancelled run, or a run that completes with another outcome, starts nothing. A linked binding takes no `checkout`, because the ended run left its checkout for its own item.

`archon workflow runs --item <holder> --json` shows each started run with `cause` `{"kind": "run_ended", "runId": <the run whose end caused it>, "sourceInstanceId"}`. The receipt's delivery ID is `<ended run ID>:<holder item ID>`. `archon trigger check` checks a linked binding as it checks any run-ended binding, does not report it as a duplicate of a same-item binding to the same stage, and does not report one that starts the workflow whose end fires it, since that start is on another item. Two linked files to the same stage over the same `kind` and `holder` are reported as duplicates whatever `items` they name.

### Name the linked items that start

With `items`, the ended run decides which holders start and what each is given. `items` is a JSON Pointer into the ended run's result that holds a list. Each entry is an item key, or an object with a string `key`. Only the holders the list names start; a holder it does not name gets nothing. An input `{ "entry": <JSON Pointer> }` reads from the started item's own entry, so each start gets its own value; `""` is the whole entry. A split that links the members it creates to their parent and returns `start: [{ "key": "m1", "brief": "..." }, ...]` starts each named member with its own brief:

```json
"on": {
  "runEnded": {
    "workflowName": "split",
    "outcome": "split",
    "linked": { "kind": "part_of", "holder": "from", "items": "/start" },
    "inputs": {
      "brief": { "entry": "/brief" },
      "part_of": { "item": "key" },
      "land_on": { "result": "/land_on" }
    }
  }
}
```

- A named key whose item holds no active link of `kind` at `holder` to the ended run's item, including a key that is no item at all, is refused: an `unmatched` receipt on the ended run's item, with delivery ID `<ended run ID>:unlinked:<key>`, a `reason` that names the key and the link, and the key on its binding, so attention also lists it for that key as a `refused_start` naming the run that caused it. The others still start, and the run still completes. Once the link is recorded, `archon trigger retry --receipt <receipt-id>` starts it on that item.
- A list that cannot be read starts nothing and is refused once on the ended run's item, naming the file and the pointer: the pointer does not resolve, its value is not a list, an entry has no key, or a key is named twice. The engine never falls back to every holder.
- An empty list starts nothing.
- An `entry` pointer that does not resolve in one entry refuses only that holder's start, on the holder.
- `{ "entry" }` is refused when the file is read unless `linked.items` is set.

`archon trigger list` shows the refusals with their reasons.

A workflow pack can declare this binding as a [`run_ended:` binding](/reference/workflow-language/#pack-bindings) with `linked`; [`archon pack bindings`](/reference/cli/#pack-bindings) writes it, checked, and `archon trigger add` registers it.

A form that starts the stage once, when every linked item has ended the workflow with the outcome, is not built yet ([issue 5867](https://github.com/coleam00/Archon/issues/5867)).

## Start a stage again when its asks are answered

A stage can end with [asks](/reference/workflow-language/#asks-decisions-a-run-leaves-on-its-item) instead of guessing: the run completes, its questions open on the item, and an operator answers them. A trigger file with `on.asksSettled` starts its binding on the same item once every ask that run left is answered or withdrawn, with the answers as an input. Nothing is held open while the questions wait. The start belongs to the host the trigger file names, as a run-ended start does. It is prepared at once when the last answer is recorded by `archon workflow answer` or by a server that serves that host, and otherwise at that host's next drain ([below](#who-prepares-the-start)). Preparing a start is not running it: admission then runs it, queues it, or under `overlap: skip` skips it, as for any binding start ([capacity and overlap](#choose-a-resource-capacity-and-overlap-policy), [one run of a workflow per item](#one-run-of-a-workflow-per-item)).

A stage that ends in an ask and starts again with the answer takes two files in `~/.archon/triggers/`. `build-after-plan.json` starts `build` when `plan` ends, as [above](#start-a-stage-when-a-run-on-an-item-ends). `build-after-answers.json` starts `build` again when the asks a `build` run left are answered:

```json
{
  "version": 1,
  "sourceInstanceId": "build-after-answers",
  "binding": {
    "bindingId": "build",
    "bindingRevision": null,
    "hostId": "alice-macbook",
    "runAsUserId": "2a568f73-e217-40ca-b17d-a784d19fd43a",
    "resource": "build",
    "overlap": "queue",
    "launch": {
      "cwd": "/Users/alice/Projects/widgets",
      "workflowName": "build",
      "inputs": {},
      "isolation": { "kind": "default" }
    }
  },
  "on": {
    "asksSettled": {
      "workflowName": "build",
      "settled": "answered",
      "inputs": {
        "decisions": { "answers": true },
        "plan": { "input": "plan" },
        "issue": { "input": "issue" },
        "progress": { "result": "/summary" }
      }
    }
  }
}
```

`build` declares `returns: { node, asks }` and the inputs `plan`, `issue`, `decisions` and `progress`, none of them required: the start after `plan` passes `plan` and `issue`, and the start after the answers passes the same `plan` and `issue` again, with `decisions` and `progress`. A run that leaves asks completes; when the last of them is answered, the next `build` starts on the item with the answers as decisions already made. A run that leaves no asks settles nothing, so the loop ends there. Each file has its own `sourceInstanceId`.

A binding starts once for a set of asks that meets all of these:

- Every ask the run left is answered or withdrawn. Answering the first of two starts nothing; answering the second starts the stage. A set replaced by a later run of the same workflow on the item before it settled can no longer settle, so it starts nothing.
- The run that left the asks is a run of `workflowName`.
- `settled` matches how the set settled: `answered` when at least one ask was answered, so a set with some asks withdrawn counts as answered; `withdrawn` when every ask was withdrawn; `any` for either.
- The binding's `launch.cwd` is in the item's project, as for a run-ended binding.
- With `option`, every answered ask of the set chose that option ([below](#start-a-different-stage-for-each-option)).

`inputs` maps each input of the started workflow to data from the set and the run that left it, and nothing else:

- `{ "answers": true }` passes the settled set as a list, in the order the run left the asks. Each entry is `{ question, closedAs, answer, option, by, via, at }`: `closedAs` is `answered` or `withdrawn`; `answer` is the stored answer (`decision` and `text`), or `null` for a withdrawn ask; `option` is the chosen option's `id` and what it `does`, or `null`; `by`, `via` and `at` say who closed it, through which surface and when.
- `{ "item": "answers" }` passes every decision on the item, this settled set's included, as the `answers` that `archon workflow runs --item <key> --json` lists, in the same order, less the `asks_settled` records and the withdrawn rulings: each answer to a wait in one of the item's runs or a run below one, each ask any run left there that was answered or withdrawn, and each ruling recorded on the item with `archon ruling record` that was not withdrawn, in the order they were answered, withdrawn or recorded (`at`), oldest first, so a decision that changes an earlier one comes later in the list. Tell the entries apart by `kind`. A wait's answer is the read's entry, with `kind: "attention"` (an older run may also hold a gate's decision, with `kind: "gate"`); it is read from its run's events, so it leaves the list when that run is deleted. A ruling entry is the ruling as the read lists it, with `kind: "ruling"`; Archon passes its text and never reads it. An ask entry is the `{ "answers": true }` entry plus `workflowName`, the workflow whose run left the ask; it has no `kind`:

  ```json
  [
    {
      "kind": "attention",
      "runId": "8d0e4b52-…",
      "node": "confirm-base",
      "occurrence": "confirm-base-1",
      "at": "2026-12-11T08:58:00.000Z",
      "via": "cli",
      "answer": { "decision": "use-dev", "text": "" },
      "by": { "declared": "maintainer" },
      "byProof": "declared",
      "fromRun": null
    },
    {
      "kind": "ruling",
      "id": "3f6c2a1e-…",
      "text": "This change does not land without a permission check.",
      "at": "2026-12-11T09:12:00.000Z",
      "via": "cli",
      "by": null,
      "fromRun": null,
      "withdrawn": null
    }
  ]
  ```

  Open asks are left out, and so are asks replaced by a later run of their workflow before they settled, whose question that later run asked again. Map both when a stage needs to know what was just decided and everything decided before it: a build started by its second set of answers then still has the first.
- `{ "result": "<JSON Pointer>" }` reads the result the run completed with, which the run keeps on its record for this. It is the same value a run-ended binding's `result` reads.
- `{ "input": "<name>" }` passes one of that run's own inputs.

The values are resolved when the set settles and frozen into the start's receipt, so an answer given, or a ruling recorded or withdrawn, on the item later is not in them, until the trigger file changes while the start waits and it is rebuilt ([check bindings after an update](#check-bindings-after-an-update)). A pointer that names nothing, a run whose record is gone when a binding reads its result or inputs, or an answer, ask or ruling on the item this binary cannot read when a binding reads `{ "item": "answers" }`, writes the receipt as `unmatched` with the reason and starts nothing. The command that recorded the answer prints it with the `archon trigger inspect` command for the receipt, and so it does for a binding whose preparation failed, for example because the stage it names is gone. The receipt is the settlement's one hand-off, so fixing the file does not start the owed stage, `trigger fire` does not rebuild the settlement's inputs, and [`archon trigger retry`](/reference/cli/#trigger) refuses once the file changed. A cause outside the file, such as the asking run's worktree left on another branch, is fixed and retried with `archon trigger retry --receipt <receipt-id>`, which starts the stage with the inputs the binding mapped and on the asking run's checkout; only a fix to the file needs the stage started by hand. Fix the file, then start the stage by hand with the inputs the binding should have passed, written to a JSON file: the answers as `archon workflow runs --item <key> --json` lists them (for `{ "item": "answers" }`, its `answers` entries of kind `attention`, `gate` and `ask`, and those of kind `ruling` whose `withdrawn` is null), and the asking run's inputs and result.

```bash
archon trigger fire --binding ~/.archon/triggers/build-after-answers.json --item <key> --inputs inputs.json
```

A binding with `checkout`, which a fire refuses, is recovered [as below](#work-in-the-checkout-the-asking-run-left).

The start is written in the same database transaction that records the settlement, so it exists exactly when the settlement does, and a set settles once, so answering the last ask twice starts the stage once. The files are read at every close of an ask. A file that does not read (not JSON, an invalid `on`, or two files with `on` that share a `sourceInstanceId`) starts nothing and refuses no close: the set settles, the other bindings start, and `archon trigger check` and the `unread_trigger_files` attention item name the file. When it may bind the set (it names the asking workflow, or names none that can be read), the settlement records it on the asking run's stop as `handOffIncomplete`, and once it is fixed, [`archon trigger retry --ref stopped:<run-id>`](#when-nothing-follows-a-run) hands the settled set on to it. A file the settlement reads leaves the stop's `handOffIncomplete`: the settlement was its hand-off. When nothing started from the close, the item is listed as `stopped`. A binding that names a missing stage or an input either workflow does not declare refuses only its own start, when it is prepared, and the asking run's stop records it as `refused`; no run is refused before it starts for it.

Answering is not starting. Who may answer or withdraw an ask is unchanged: the rule of the run that left it. The started run acts as the binding's `runAsUserId`, as any binding start does, so an operator who may answer and may not start work still only answers.

`archon workflow runs --item <key>` shows the started run's `cause` as `{"kind": "asks_settled", "runId"}`, naming the run whose asks they were. The receipt records that run as its `sourceActor` (`{"source": "archon-asks-settled", "id": <run id>, "display": "answered" | "withdrawn"}`) and uses its ID as the delivery ID. `archon trigger check` lists asks-settled bindings under `asksSettled` and reports one whose asking workflow declares no `returns.asks`.

Asks-settled bindings need the database store, as asks do. A [`wait: attention`](/reference/workflow-language/) node is unchanged: it pauses its own run and resumes it with the answer, and starts nothing.

A workflow pack can declare this binding as an [`asks_settled:` binding](/reference/workflow-language/#pack-bindings); [`archon pack bindings`](/reference/cli/#pack-bindings) writes it, checked, and `archon trigger add` registers it.

### Start a different stage for each option

An ask's options can lead to different stages. `"option": "<id>"` in `on.asksSettled` narrows a binding to answers that chose that option, so one ask offering `send-back`, `replan` and `hold` can start `deliver` again on `send-back`, start `plan` on `replan`, and start nothing on `hold`. Two files on the same asking workflow do it:

```json
"on": { "asksSettled": { "workflowName": "deliver", "settled": "answered", "option": "send-back", "checkout": "asking-run" } }
```

```json
"on": { "asksSettled": { "workflowName": "deliver", "settled": "answered", "option": "replan" } }
```

The rules:

- `option` is one option `id`, as the ask declared it, and takes `"settled": "answered"`: a withdrawn ask chose nothing. When the asking workflow [declares its options](/reference/workflow-language/#declared-options-one-set-for-every-ask), `archon trigger check` reports an `option` that is not one of them (or `other`): no answer would start the binding.
- The binding starts when the set has at least one answered ask and every answered ask chose that option. Withdrawn asks are not counted. The engine compares the chosen option's `id` and never reads answer text.
- A set whose answered asks chose different options matches no binding with `option`. Neither does an answer that chose no option the ask offers, such as a text-only answer. The reserved `other` is an option, so a binding may name it.
- A binding without `option` starts as before, whatever was chosen.

`archon trigger check` reports two files in one project, on the same asking workflow, that would both start when one option is chosen: two files naming the same option, or one naming an option beside one that names none and takes answers. Two files that name no option and start different stages are not reported; several stages may start on one settlement on purpose.

When a settled set starts nothing, because no binding names the option chosen or no binding matches at all, the answer says so on every surface: `archon workflow answer` ends its reply with "No trigger binding starts on this settlement, so nothing was started.", and the `--json` output, the chat `attentionAnswer` and `attentionWithdraw` tools' replies and the `POST /api/attention/answer` or `/withdraw` reply have `"nothingStarted": true`. A choice like `hold` reads as a stop, not as a lost start.

### Work in the checkout the asking run left

By default the started run gets a fresh worktree cut from the base branch. With `"checkout": "asking-run"` in `on.asksSettled`, it works on the branch of the run that left the asks, at the commit that run ended on: a build that stopped to ask continues its change once the answer is in. The rules are those of [`checkout: "ended-run"`](#work-in-the-checkout-the-ended-run-left): the binding's `launch.isolation` must be `{ "kind": "default" }`, a workflow that changes its checkout continues on the branch, one with `mutates_checkout: false` gets a worktree of its own cut at the commit, and a start never falls back to the base branch.

```json
"on": {
  "asksSettled": {
    "workflowName": "build",
    "settled": "answered",
    "checkout": "asking-run",
    "inputs": { "decisions": { "answers": true } }
  }
}
```

The branch and commit are read when the asking run completes, not when its asks settle, and kept on that run's record with the worktree that holds them: the run's own, or, for an asking run with `mutates_checkout: false`, the worktree of the run whose checkout it was given. Completion keeps the asking run's own worktree, where it would otherwise have removed it: its terminal record says `retained` with reason `in_use`. Cleanup keeps that worktree while the asking run's asks are open, whichever run's worktree it is, and reports why, for example `run <id> left open asks that will hand over this checkout`; once the last ask closes, the start it hands the checkout to holds it as above, and once nothing will take it, cleanup may remove it. A worktree removed by hand before the asks settle refuses the start. When the last ask closes and the worktree is still there, the branch and commit are handed to the start and shown on its receipt as `checkoutFrom`. The start checks the worktree again when it runs, so one removed while the start waited for its host or its resource is refused too; unlike `checkout: "ended-run"`, the branch is never checked out again in a new worktree.

The start is refused, naming why:

- **The asking run left no branch** (it ran in place, its worktree was gone or on another branch when it completed), **its worktree is gone when the asks settle**, **its record is gone**, or **it recorded no checkout**, because the file gained `checkout` after the run completed or an older Archon ran it. The receipt is `unmatched` with a `reason` that begins `Checkout:`; `archon trigger list` shows it.
- **The worktree is gone when the start runs.** The started run fails before its first node with `launch_failed`, naming the worktree.
- **The branch moved after the asking run's commit, or is gone.** This holds for a stage with `mutates_checkout: false` too: its copy is cut only while the branch is still at that commit. The started run fails before its first node with `launch_failed`, and `archon workflow get <run-id>` shows the branch, the commit it is at and the commit the asking run ended on.

`archon trigger check` reports a binding whose asking or started workflow pins `worktree.enabled: false`, and its start is refused when it is prepared. `archon trigger fire` refuses a file with `checkout`, because a fire has no asking run.

Once the cause of a refusal is fixed, `archon trigger retry --receipt <receipt-id>` starts the stage with what the binding mapped, on the asking run's checkout; the receipt is the one the answer printed or `archon trigger list` shows. Start it by hand only when the retry does not apply: the trigger file changed since the refusal, or the start was refused while its inputs were mapped (`inputs_unmapped`), which records no start. To start a refused stage by hand, adopt the run that holds the checkout, not necessarily the asking run. It is `metadata.asks_checkout.handoff.runId` in `archon workflow get <asking-run-id> --json`: the asking run itself, or, for an asking stage with `mutates_checkout: false`, the run whose checkout it was given. The read-only stage's own copy is throwaway, and adopting it is refused once it is cleaned up, as for [a read-only check](#work-in-the-checkout-the-ended-run-left). When the answer that settled the set prints the stage as not started, it names that run in the command it prints.

Pass what the binding would have passed, too. `--adopt` carries the checkout, not the answers or inputs, and a stage started without its answers runs without the decisions. Read the answers from `archon workflow runs --item <key> --json` (the `answers` entries of kind `ask` whose `runId` is the asking run, or all of them, with the `attention` and `gate` entries and the `ruling` entries whose `withdrawn` is null, for an input mapped from `{ "item": "answers" }`) and the asking run's inputs from `archon workflow get <asking-run-id> --json`, then give each input the binding maps with `--input`, or `--input-file` for one held in a file:

```bash
archon workflow run --workflow build --project <project> --adopt <holder-run-id> --item <key> \
  --input-file decisions=decisions.json --input plan="<the asking run's plan>"
```

When `asks_checkout` records a refusal or nothing, or the worktree or branch is gone, or the branch moved, run the asking workflow again on the item instead: adoption continues the branch as it is now and does not check the commit.

### Who prepares the start

The start is always written with the settlement, whichever surface recorded the last answer. Preparing it belongs to the host the trigger file's `hostId` names, as for a run-ended binding, so when the start is prepared depends on which process recorded that answer. Preparing it hands it to admission, which runs it at once only when its resource has a free slot and no other run of its workflow holds the item. Otherwise it waits in its host's queue under `overlap: queue`, or is recorded skipped under `overlap: skip`. The asking run is already complete when its set settles, so a binding that starts the asking workflow again is never held behind that run.

- **`archon workflow answer --ref` or `archon workflow withdraw`.** Right after the commit, the CLI process prepares the starts its settlement wrote, each on the host its binding names, and spawns the executor of each one admission admits, as the end of a hand `workflow run` does for a run-ended binding, then drains this install's hosts ([who drains](#start-a-stage-when-a-run-on-an-item-ends)). No trigger host needs to be running. A start that still waits is printed with what will admit it.
- **The server: the Web UI, the API or chat.** The server runs work only for [the install's trigger host](#the-installs-trigger-host) and its adopted IDs, which is also the host `archon pack bindings` defaults to when it runs on the same install with the same environment. A start on that host is prepared on its loop, within about five seconds. A start on any other host waits as a pending binding to be prepared at that host's next drain: a CLI run ending on an install that drains it, that install's next `archon workflow wake` pass, a `trigger fire`, `archon trigger drain --host <hostId>` or the loop of a server that serves it. The server never prepares a start for a host it does not serve. If you answer through the server, name the server's host in the binding, or run that host's drain.
- **A process that dies after the commit.** If it died before the start was admitted, the start waits as a pending binding until its host's next drain, such as the next `archon workflow wake` pass, which prepares it exactly once and admits, queues or skips it like any other start. If it died after admission and before spawning the executor, the run exists as `pending` and no drain retries it; run it once with `archon trigger execute <request-id> --host <hostId>`, as [for a run-ended start](#start-a-stage-when-a-run-on-an-item-ends).

## Limit how often a stage starts on an item

A loop that spans runs needs a round limit: a check returns a change to the build, the build's end starts the check again, and nothing ends it. `binding.limit` caps how many times one binding starts its stage on one item:

```json
"binding": {
  "bindingId": "check",
  "limit": { "name": "check", "starts": 3, "resetOn": "plan" },
  ...
}
```

- **What counts.** Admission counts, per item, the starts it admitted under `name` and those still queued, since a queued start is already promised. A start that waited in the queue across a reset counts in the new count once it runs. A start that was skipped, refused or withdrawn does not count. The count lives in the item's start requests, so it survives restarts. Every binding file that names the same `name` counts against one number.
- **At the limit.** Admission refuses the next start, in the transaction that would admit it, and writes no request and no run. The binding is `rejected` with a reason that names the limit, the item and how many starts were used; `archon trigger list` and `archon trigger inspect <receipt-id>` show it. When a run's end (a run-ended binding) or its settled asks (an asks-settled binding) on the same item caused the refused start, nothing follows the run, so `archon workflow attention` lists the item as [`stopped`](#when-nothing-follows-a-run) with a `limit`: its `name`, `starts`, `granted` and `used`, and the `bindingId`, `workflow` and `receiptId` of the refused start; its text gives what allows one more start: an answer to an asks-settled binding that grants the limit, or an admin's `archon trigger retry --receipt <receipt-id> --binding <binding-id> --grant` (below). A plain retry is refused at the limit again. The limit is recorded even when the run left asks or waits. An open ask hides the stop until it closes. An open wait hides it too, unless the stop also names a start refused before launch, which shows beside the wait. A start of that workflow on the item by hand, or a start a granting binding makes, moves the item on and closes the listing. A refused start that a fire, a schedule, a webhook or a label caused has no run to stop, and a [linked](#start-a-stage-on-an-item-when-the-items-it-links-to-end) start's limit counts on the item it was for, not on the run's own; attention lists either as a `refused_start` item on its item instead (see below). The engine writes no ask and starts nothing in its place.
- **Reset.** When a run of `resetOn` completes on the item, the count starts again, and so do the grants: only starts and grants made after that completion count, plus starts still waiting in the queue at that moment, which run after it. The completion is recorded in event order, so a start in the same second as the reset still counts on the side it happened. Without `resetOn` the count never resets by itself. The reset is recorded apart from the run, so cleaning up that run later does not bring earlier rounds back.
- **One more round.** An asks-settled binding with `"grants": "<name>"` allows one more start on the item each time it starts: the answer that settles the asks is how an operator raises the limit for that item alone. No answer text is read; the option the binding matches on is the decision. Only an asks-settled trigger file may set `grants`. An admin can also grant one more start directly, on the refused start: [`archon trigger retry --receipt <receipt-id> --binding <binding-id> --grant`](/reference/cli/#trigger) starts it again past the limit, once per refusal, while the refusal still stops its item, and records who granted it. Admission counts that start as granted and used.
- **No item.** The count is per item, so a limited start that names no item is refused, and the file store, which keeps no items, refuses every limited start.

A stage reads where its limit stands from `archon workflow runs --item <key> --json`: its own run's `startLimit` names the limit it started under, and `startLimits` lists each limit on the item with `starts`, `granted`, `used`, `left`, `since` (when the count last reset, or null) and `bindings`: the trigger files on this install whose binding counts under the limit, each with its `bindingId`, the `workflow` it starts and, for a run-ended binding, the `runEnded` `{ workflowName, outcome }` that starts it (null for an asks-settled one). A stage finds the limit of the binding its outcome would start there, by that binding's id or by its own workflow and outcome, without knowing how the limit is named. `bindings` is null when the trigger files did not read. A limit is listed once a start has counted under it on the item, so a binding with no entry has every start left. `used` counts the starts still queued under the limit as well as those admitted whose run is still live or was claimed; a start whose run was cancelled or failed while still pending, so it never ran, does not count. `left: 0` means no further start is allowed without a grant or a reset, not that the reading run is the last: starts already queued still run. A stage that reads `left: 0` while none of the item's `queued` starts is of its own workflow is the last allowed round, and can leave an ask instead of returning the change. A binding without `limit` starts as often as it matches.

A pack declares this as [`limit:` and `grants:`](/reference/workflow-language/#pack-bindings), and `archon pack bindings` names the limit after the binding, so all of its outcome or option files share one count. An older binary on the same database neither counts a limited start it prepares nor records a reset when it completes a run.

## Choose a resource, capacity, and overlap policy

`resource` names the work that must not overlap. Use the same sufficiently qualified resource for every schedule or webhook binding that can mutate that work. A trigger ID or workflow name does not imply a resource.

`capacity` sets how many runs can hold the resource at once. Admission reads it fresh for every start, drain and resume, from three sources, lowest first:

1. The number the resource's slot recorded. A new slot starts at `1`, so by default runs for one resource never overlap. A start that declares no number uses the recorded one and leaves it as it is.
2. The capacity the start declares: a binding's `"capacity": 2` or a pack binding's `capacity:`, or, for a hand start and for a binding that sets none, the workflow's `resource: { name: build, capacity: 2 }`. Each start that declares one is checked against its own number, so bindings that share a resource do not need to agree. A binding start records the number on the slot, where later starts that declare none, drains and resumes read it; a hand start or a sub-run is only checked against it.
3. The install config in `~/.archon/config.yaml`, which wins:

   ```yaml
   concurrency:
     resources:
       build: 5
   ```

   The key is the resource exactly as runs hold it: a workflow's `resource:` name, or a binding's full `resource` when its workflow declares none.

Raising a capacity admits queued work at the next drain or start. Lowering it ends no run that holds a slot; it only blocks new admissions until enough holders finish. Capacity `1` means runs for the resource never overlap. Deleting `capacity` from a binding or workflow does not lower the slot, which keeps the number it recorded: declare the new number, or set it with [`archon capacity set`](/reference/cli/#capacity).

The `overlap` setting controls a request that arrives while the resource is full:

- `skip` records the blocking run and retains no promise to execute later.
- `queue` retains the prepared request in its host's durable queue: first in, first out, with starts of an item with [priority](/reference/cli/#item) ahead of the rest.

When a `trigger fire` with a delivery ID and source run is skipped, the engine records one notice on the source run if its shared 50-notice allowance has room, even after the run ends. The notice names the binding, resource and blocking run or request and says the fire was dropped rather than queued. Inspect it with `archon workflow attention --notices --since 24h --json` or follow `archon workflow attention --watch --notices`. Scheduled skips and fires without a delivery ID or source run produce no notice. At or above the ceiling, admission records the skip without a notice. The skip remains visible through `archon trigger inspect`. A storage failure still fails admission and the host reports the preparation failure. Replaying the same delivery adds no second notice.

A queued request blocks newer starts of its own host on the same resource, so a host's queue keeps its order, except work held back because another run holds its checkout (below). A start of an item with [priority](/reference/cli/#item) is the one exception to arrival order: it goes ahead of older ordinary requests of its host and is blocked only by older priority ones. A queued request of another host is waiting only for that host to drain it: it holds no slot and blocks nothing, keeps its place, and takes the next free slot when its host drains. So a hand start takes any free slot, and a drain admits its own host's requests past another host's older ones. On a busy resource, hand starts and a host that drains often can therefore delay the queued work of a host that drains less often. Different resources can run concurrently. Pending and running root runs hold their resource; a run releases it when it completes, fails, or is cancelled.

A paused run gives back its resource at a host-continued wait. Once its process stops at a time, event or attention wait, the run releases its slot and later work can be admitted. Its continuation takes a slot again before it executes, ahead of queued new starts, because the run never lost its admission. When the resource is full, the run stays `paused`, keeps any answer it was given, and waits for capacity: `archon workflow wake` reports it as `waiting_for_capacity`, and a continuation host retries it about once a minute. Paused runs that wait for capacity take free slots in the order they were first refused. A refused resume keeps the run's place once it is ready to continue, its wait due or signaled or its pause answered, whichever surface resumed it. A refused resume of a run that is not ready records no place, so it holds no capacity. A parent blocked on a child workflow, a container write-back, and any container run keep their slot until they continue, because no continuation host retries them. A run paused because its source is unreadable also keeps its slot, even when a continuation host will retry it. Automatic continuation of waits and unreadable-source pauses requires a continuation host: `archon serve`, or [`archon workflow wake --watch`](/reference/cli/#workflow-wake). Runs paused before this behavior existed keep their slot until they continue.

A run admitted on a resource holds its checkout until it completes, fails, or is cancelled, including while it is paused and has given back its slot. Admission therefore passes over a queued request that would run in a checkout another run admitted on the same resource holds: the same `in-place` directory, or the same explicit worktree `branch` in that codebase. The request keeps its place in the queue, and the free slot goes to the next request that can run. When that run ends, the request is admitted ahead of later requests of its own rank for that checkout, one request per checkout at a time; a later priority request for the checkout still goes first. A priority request held back this way does not hold the slot either: runnable ordinary requests behind it take free slots meanwhile. A new request for a held checkout queues, or with `skip` is skipped, with the holding run as its blocker. A worktree lane without a `branch` gets its own checkout and is never held back this way.

A worktree can also be promised to another start: a run handed it to a start that is being prepared or is queued, or left open asks or waits that will hand it on. A start that names that worktree's `branch` is refused with `checkout_refused`, and records no run. This is decided when the start is admitted, so one that was queued before the promise is refused when its turn comes. Its refusal records `checkoutHeld`: `runId`, the run that made the promise; `waitingFor`, what the promise waits for (`preparation`, `capacity`, `asks` or `waits`); and the `itemKey` or `requestId` that releases it. `archon trigger inspect <receipt-id>` words this, with the command that releases the checkout, as `refusedBecause`.

### Starts on a provider waiting for a usage limit

While a run is paused at a [usage-limit wait](/reference/configuration/#workflow-attention-and-continuation-settings), a new binding start whose workflow invokes that provider is not admitted, whatever the capacity: it would get a worktree and a branch, run to its first AI node and pause there on the same limit. The provider is the one the waiting node's failure was bound to, and the providers a start invokes are recorded when it is prepared. A limit belongs to the credential that ran out, which the failure records too: it holds a start only when the start's project would spend that credential now (its default, else the install's, as at a start). A start is held while any such limit is live, until the latest such reset. When the operator switches the default to another credential (`credentialUse`), the next drain admits the starts that would now spend it, and the paused runs on the old credential go again at the next wake pass. Archon never switches a credential by itself. A limit recorded before Archon named the credential holds every start of its provider, as before. It is queued with the paused run as its blocker, also under `overlap: skip`: the limit passes by itself at a recorded time, so the start keeps its place rather than waiting for a fire that may not come, and the first drain after the reset decides it again in queue order: it starts then only if nothing else holds it, such as its item, an older request of its host, its checkout, a full resource or the run limit. A start that something else holds at the same moment, such as a full resource, follows its `overlap` as before. `archon trigger inspect <request-id>` names the provider, the reset time and the paused run as `usageLimit`, and `archon workflow attention` lists the start as `usage_limited_start`, with the credential that ran out and the operation that switches it. Admission reads only the recorded wait and its reset, never error text, so a limit that clears early, because the run was resumed or cancelled, withdraws this hold at the next drain.

A start on another provider is admitted as before, also past held starts of its own host. A hand start (`archon workflow run`, chat or API) records no providers and is never held this way: its checkout already exists when it asks. A start prepared by an older Archon records none either. The paused run keeps its own place, as above.

### One run of a workflow per item

A start that names an [item](/reference/cli/#items) is not admitted while another run of the same workflow on that item is not terminal, whatever the capacity and whether or not the workflow declares `resource:`. Two starts that name one item and one workflow, from a repeated trigger, an item event that arrives twice, or an operator and an agent starting the same stage, therefore never work the item in two checkouts at once. The start waits or is refused by the policy it already has:

- A binding start follows its binding's `overlap`. With `queue` it stays queued, keeping its place, and is admitted by a drain once the holding run ends. With `skip` it is recorded skipped with the holding run as its blocker.
- An operator start (`archon workflow run`, the API, the console or chat's `/workflow`, all through `runStart`) is a start like a binding's under `overlap: queue`: it stays queued, keeping its place, and is admitted by a drain once the holding run ends. `archon workflow run` follows it once it is admitted; `--no-queue` refuses it instead, withdrawing the queued request. Chat says the start is queued and names the run it waits behind.
- A failed run on the item stays failed while another run of its workflow holds the item; `archon workflow resume` refuses it and names that run.

A run holds its item from admission until it completes, fails, or is cancelled, including while it is paused. A start that is still queued holds nothing. Starts of the workflow on another item, starts of another workflow on the item, and runs on no item are admitted as before. `archon workflow runs --item <key>` shows each waiting or skipped start and the run it is held behind, and says when that run's owner is gone, with `archon workflow resume --run <run-id>` and `archon workflow abandon --run <run-id>`; the engine never ends the holding run by itself.

Guarded starts also wait behind live runs outside the resource, including manual runs and runs on other resources, when they hold the same directory or registered reusable worktree. The holding run is named in inspection. Workflows declaring `mutates_checkout: false` can proceed beside these foreign holders. On their own resource they wait only for a run that may change the checkout, and run beside other runs that declared `mutates_checkout: false` there, paused ones included; a start that may change the checkout waits for every run of the resource holding it. The resolved declaration is captured during preparation, so later workflow edits do not change a queued request. Older stored requests without that declaration are treated as guarded. Admission observes holders without changing their state. Foreign pending runs hold their checkout only during the executor's five-minute dispatch window; running and paused holders keep blocking until they end. Expiry releases only foreign checkout occupancy, leaving the pending run and any resource admission unchanged.

A drain processes untouched queued requests assigned to one host and admits them while the resource has free capacity.

Host listing retains failures for damaged requests assigned to the selected host, including malformed launches or a file request that disagrees with its containing slot. The host drains independent resources before reporting those failures together, preserving the request ID and original error (and the document path for file requests). On a damaged resource, drains can admit valid predecessors up to the first malformed request; they never pass that entry. Damaged data stays unchanged for repair. Direct resource drains use the same valid prefix and log the damaged request ID; new admission, resume, and request inspection remain strict. `trigger fire` reports failures belonging to its receipt as command failures. Failures belonging to other receipts, or whose receipt cannot be identified, produce warnings while the accepted receipt is printed; `trigger drain` still fails for any reported drain failure, and for any start it refused, which it names with the command that starts it again.

In the file store, a missing or corrupt slot queue or request envelope may hide which host owns a candidate. Listing reports those unclassifiable candidates as unattributed failures with their document paths and original errors. The host attempts independent resources before reporting failure. Unreadable slot membership reports its document error when it could affect admission, drain, or resume. An intact admitted request on a different resource with a provably separate checkout does not prevent independent work from draining. Repair damaged documents before relying on drain to reach their resource or checkout. A request whose host is known is reported as a failure even when it is the resource's only queued member. A start receipt document that cannot be read, or whose own fields or binding ids do not validate, is reported on every host pass as an unattributed failure naming its document path and keeping the original error. Its bindings are not prepared until the document is repaired; the document is left unchanged, and other receipts and queued requests continue. One binding of a readable receipt that does not validate is reported, in both stores, to the host it is pending on, naming its receipt and binding; it is never prepared, and the receipt's other bindings prepare as usual. When its start was already queued, the next drain takes the request out of the queue and puts the binding back to pending, so the start does not run and the drain reports it. Writing a sibling keeps it in the document as it was stored.

The server rechecks its own host about every five seconds, including requests waiting on foreign holders. On a CLI-only host, the process that ends a run starts what its end caused and drains every host this install serves (see [who drains](#start-a-stage-when-a-run-on-an-item-ends)), so work queued behind any run that ends on this install is admitted when it ends, hand-started or not. Each `archon workflow wake` pass drains the same hosts, so a start whose admitter died waits one pass. `archon trigger drain --host <hostId>` runs one drain and can run after every earlier Archon process has exited, because the queue is durable. It is still needed, scheduled or by hand, in what is left: a host this install does not drain, whose queue its own machine drains; and, with no wake watcher running, a slot freed by a process that drains nothing (a run the server ends on a host it does not serve, or one held by another machine's run), or an admitter that died. Neither recovers a request that was already admitted to a run; run that with `trigger execute` (below).

A malformed stored checkout-guard declaration or provider list is never admitted. Drains pass over that request and log `resource_start.invalid_queued_admission_metadata` with its request ID, so valid queued work can continue. The request stays queued and can be inspected and withdrawn with the trigger CLI. New starts with malformed declarations are rejected before storage.

If a known foreign admitted run has a missing or corrupt stored launch and no recorded working path, admission cannot identify its checkout. Guarded starts targeting an in-place path or explicit branch wait (or skip) with that run named as blocker until its launch is repaired or it ends; read-only starts and branchless worktrees can still proceed. SQL logs `db.foreign_launch_invalid_checkout_unknown` or `db.foreign_launch_missing_checkout_unknown` with the foreign run ID.

The file store records admitted run membership in its slot independently of the request, retaining it when a paused run gives back capacity. Slot documents written by older versions remain readable; releasing an older holder records its membership before removing the capacity holder. In both stores, surviving local slot membership requires a matching admitted request; admission, drain, and other local resumes fail until that evidence is repaired or the holder ends. Recorded slot membership determines whether a holder is local or foreign, even when its request falsely names another resource. A request that disagrees with its local slot membership is rejected; a proven foreign holder still permits read-only starts.

A run released by an older version may have neither retained membership nor a capacity holder. Its request alone cannot establish its resource: a request with readable admitted status, resource, and prepared launch keeps that checkout serialized even for read-only starts, while independent checkouts can proceed. Damaged `hostId`, `id`, `overlap`, `blocker`, or `position` fields do not prevent this checkout-only observation. Direct local requests and resume still require a valid complete request. Unreadable checkout projections fail admission and direct drains explicitly. An intact admitted request without contradictory slot membership can resume through normal capacity arbitration, including a paused or failed run released before the upgrade. The checkout remains held while the run is paused.

When independent slot membership is absent, a historical resume trusts the surviving structurally valid admitted request's resource association. If that resource field was damaged to name another valid resource, serialization on the original resource is not guaranteed until the admission evidence is repaired or the holder ends. Surviving contradictory membership is still rejected, guarded starts still wait behind foreign checkout holders, and capacity waiters keep their original priority.

If an older released holder also loses its request document, the stored data cannot distinguish it from a manual run. It receives foreign-holder behavior, so read-only starts can pass it even on its former resource. Preserve or repair the request and slot membership before relying on same-resource serialization in that damaged state.

An owned launch that records a preparation error, such as failing to create isolation, ends its still-pending run as `failed`. The full error remains in `trigger inspect` (by receipt or request ID) and `workflow get`. Attention watchers show the run ID and `launch failed before the first node`, without error text; for a run that start refused in preflight, such as for a credential, an effort its model does not offer, an item's landing branch that is missing from the remote, cannot be read, is unclear from the item's records, or cannot be used by a run that works in place, or a base branch that changed while the start waited, they show the refusal's message instead. Terminal runs no longer hold resource capacity, so the next drain can admit queued work.

If a request was admitted but its run remains `pending`, for example because its host stopped or was killed without recording a preparation error, inspection supplies an explicit `trigger execute` retry. `archon trigger list` names such requests under each receipt's `awaitingExecution`, and `archon workflow runs --item <key>` shows them on the item; it reads `unowned` only when its hand-off recorded that it started nothing or the process it was handed to is gone, and `unknown` when that cannot be told. The engine admits only one execution claimant. A drain does not retry it automatically, and the run keeps holding its resource until it runs, is cancelled, or is abandoned. `archon workflow cancel --run <run-id>` withdraws it when no process on this machine holds it, so it never starts. Cancel cannot see a starter on another machine that shares the database, so when the request's host runs elsewhere, cancel it only once that host is stopped ([`workflow cancel`](/reference/cli/#workflow-cancel)). Archon does not infer failure from process death. On a server, a launch error logs `resource_start.start_failed` with the run ID and the `archon trigger inspect` command for its recorded status and recovery options. A start refused in preflight logs `resource_start.run_unsuccessful` at warn instead, with the run ID and the refusal.

To stop a running run that a `trigger execute` process owns, use `archon workflow cancel --run <runId>`. Cancel stops its process trees and confirms them gone, then records the run as `cancelled`, which releases the resource, and the next drain admits queued work for it. When it cannot confirm that every process is gone, or a process outside a node's group still holds the node's output, it sets a [run hold](/reference/cli/#run-holds) first: the run is `cancelled`, but its resource and checkout stay occupied and queued work for them keeps waiting. The hold's reason names what was not confirmed (`archon hold list`). Stop it, then release the run with `archon hold withdraw --run <runId>`, which drains. A run the server executes has no detached owner process, so `archon workflow cancel` refuses it and leaves it unchanged; cancel it from that server instead (Web UI, API, or chat).

A `trigger execute` process stopped with SIGTERM or SIGINT ends its node processes and marks its own running run failed before it exits, which also releases the resource, unless a process it could not confirm gone holds the run. A crash or SIGKILL cannot do that and leaves ownership ambiguous.

If an admitted run has ambiguous ownership after a crash, inspect the request and its blocking run. `archon workflow abandon` is the explicit escape hatch here. If the run's owner answers on this host, abandon stops its process trees before recording the run cancelled, as cancel does. A waiting start can then be admitted, unless the stop set a run hold for a process it could not confirm gone: then the start waits, and owned checkouts are retained, until you stop that process and run `archon hold withdraw --run <run-id>`. If no owner answers, abandon records the run cancelled and prints the host and pid the run recorded; an owner on another host cannot be stopped from here, so verify it has stopped before abandoning. Archon does not abandon a run because it is old or unreachable. Automatic queue draining and recovery of ambiguous execution are separate operations.

### Workflows that declare a resource

A workflow can name the resource its runs hold with a top-level `resource:` field:

```yaml
name: build
description: Build one item
resource: build
nodes: [...]
```

Every run of that workflow then takes a slot on the resource, however it starts: `archon workflow run`, a chat or API start, a `workflow:` sub-run, or a binding. A binding that starts it admits the run on the workflow's resource instead of the binding's own `resource`, so binding starts and hand starts count against one slot, and the binding's `capacity` is a declared capacity for the workflow's resource. The name is used as written: `concurrency.resources.build` in the install config is the number for every workflow that declares `resource: build`, across projects.

To set the capacity that starts of the workflow declare, write `resource: { name: build, capacity: 3 }`. Hand starts and sub-runs declare it, and so does a binding start whose binding sets no `capacity`; a binding's own `capacity` wins over it. Without either, a start declares none and uses the number the slot recorded, which is 1 for a new one. A number a hand start or sub-run declares applies to that start only; a drain uses the number the last binding start to declare one recorded.

An operator start of a full resource (`archon workflow run`, the API, the console or chat, all through `runStart`) queues on the resource as a binding start under `overlap: queue` does, and a drain of its host admits it when a slot frees. `archon workflow run` follows it while it is queued; `archon workflow run --no-queue` refuses it instead and withdraws its request. Ctrl-C stops following and leaves the start queued; `archon trigger withdraw --request <request-id>` withdraws it.

An included workflow runs inside its parent's run and takes no slot of its own. A `workflow:` sub-run takes none when one of its ancestor runs already holds the same resource, so a workflow that runs another declaring its resource holds one slot. A sub-run whose ancestors hold no slot on its resource waits for one in its parent's process, as a `pending` run that prints `Waiting for resource 'build'` and starts when a slot frees. A queued trigger request holds no slot, so such a start takes a free slot before it, and on a busy resource can delay queued work. It holds no queue position itself, so a waiting process that dies strands nothing. If admission fails while the start waits, for example because the install config became invalid, the run is cancelled with the reason; a run an operator cancels while it waits ends without a slot. A workflow without `resource:` that no binding starts takes no slot; a start of it on an item still waits for another run of it on that item ([one run of a workflow per item](#one-run-of-a-workflow-per-item)).

A sub-run of a workflow that declares a resource waits for its item the same way. While another run of the workflow holds the item, the slot is not given to it even when one is free, and it prints `Waiting for item '<key>'` instead of the resource. It also waits, with a slot free, while another run holds its checkout, and the message names that run. A start of a workflow without `resource:` waits for a held checkout the same way. A binding start admitted before its checkout path was known, which finds the checkout held only when it runs, waits too, keeping the slot and item admission gave it. A waiting start records what it waits for on its run (`metadata.start_wait`).

## Hold all new starts on an install

To stop new work from starting without cancelling anything, for maintenance, a restart, a full disk, a spending limit or a machine you need for something else, set the install hold:

```bash
archon hold set --install       # nothing new starts
archon hold withdraw --install  # start what was held
```

To hold only part of the install, name a project or an item. An item hold also holds every item `part_of` it, so holding a work order holds its members:

```bash
archon hold set --project archon --reason "App-mode switch"
archon hold set --project archon --item WO-12
archon hold allow --project sasha    # let sasha through the install hold
archon hold list
```

An allow is an exception to the broader holds that keep its scope when it is set, and it ends when the hold it excepts is withdrawn: hold the install again later and the project is held again. See the [CLI reference](/reference/cli/#hold) for the rule that decides which holds keep a start.

To hold an item only until another one has landed, add `--until-item <other-key>` to `archon hold set --project <p> --item <key>`. To wait for a pull request instead, whoever merges it, add `--until-pull-request <url>`. The hold then goes by itself and starts what it kept. A stage can set it from a `bash:` node and end: its next start waits, then goes on in the same checkout.

A hold is a fact of the install's database: every process that uses it sees it, it survives restarts, and a withdrawal (`archon hold withdraw`, or `POST /api/hold/withdraw`) removes it. While a hold keeps a start, it is not admitted from any source, and nothing that would have started is lost:

- **Timers, `trigger fire`, webhooks and polls.** The receipt is recorded as usual, but its binding is not prepared. It stays pending, so no source is captured and no request is admitted, queued or skipped.
- **Run-ended and asks-settled hand-offs.** A run that ends while the hold is set finishes normally and writes the start it owes; that start stays pending like a fired one. The same holds for a settlement of asks.
- **Ended items.** A start the hold keeps has no role yet, step or observer, because only preparation records one. It does not reopen an ended item or refuse `archon item end`; after the withdrawal, once it is prepared and queued as a step, it opens the end as any new step does. It does hold back the stop of the run that caused it.
- **Queued requests.** Requests already waiting for capacity, their item or their checkout keep their places and are not admitted. A held request does not keep a start behind it that no hold keeps from being admitted.
- **Operator starts** (`archon workflow run`, the API, the console or chat's `/workflow`, all through `runStart`). The start is recorded like a fired one and stays pending until no hold keeps it. `archon workflow run` follows it meanwhile; Ctrl-C stops following and leaves the start pending. `archon trigger withdraw --request <receipt-id>`, with the receipt the start printed, drops it, and it does not run once the hold goes. Chat says the start is recorded but not prepared yet, that a hold may keep it, and names the `archon trigger inspect` command for its receipt.

Runs already running or paused are not touched: they finish, pause at their waits, resume and take answers as usual. A run admitted before the hold, and a `workflow:` child of a running run, still start and take their resource slot. A failed top-level run is not resumed while a hold keeps it, by hand or by a scheduled retry: it stays `failed`, and resumes after the withdrawal.

To update Archon, you do not need to wait for running runs to end: a run that ends after the update leaves its next start to the installed version ([after an update](#start-a-stage-when-a-run-on-an-item-ends)). A waiting start a run's end or settled asks caused also follows its trigger file when you register it again ([check bindings after an update](#check-bindings-after-an-update)).

`archon hold list`, `archon workflow status`, `archon workflow attention`, `archon trigger list`, the `trigger fire` output and `archon workflow runs --item <key>` say which holds are set, who set them, when and why, and which starts they keep; with `--json` they carry `holds` and the held starts ([CLI reference](/reference/cli/#hold)). [`archon doctor`](/reference/cli/#doctor) names the holds on the install, on projects and on ended runs, and counts those on items. Over HTTP, `POST /api/hold/set`, `/api/hold/allow` and `/api/hold/withdraw` set, allow and withdraw, and `GET /api/hold/list` returns the holds and allows ([API reference](/reference/api/#attention-queue)), with the same results and refusals as the CLI.

`archon hold withdraw` drains each host this install serves; a start another hold still keeps stays held, and the withdrawal names that hold ([who drains](#start-a-stage-when-a-run-on-an-item-ends)). Held starts on a host this install does not drain stay held for that host's own drain; the withdrawal names those hosts. A withdrawal over HTTP drains the server's own trigger host at once. Held bindings are prepared in the order they arrived, with the workflow source and run configuration as they are at the withdrawal, and then admitted, queued or skipped by their `overlap` as at any other time. An `overlap: skip` start is therefore skipped only if capacity, its item or its checkout blocks it after the withdrawal, never because of the hold. Requests that were already queued go first, so the held starts do not jump them. Each start is admitted at most once. A frequent timer on an `overlap: queue` binding builds up one start per tick during a long hold; withdraw the ones you do not want while the hold is set, each with `archon trigger withdraw --request <receipt-id>` (`archon workflow status` lists the held starts with their receipts, and `archon workflow runs --item <key>` those of one item). Do it before you withdraw the hold: that withdrawal drains the host, and a start nothing else blocks then runs without stopping in the queue. Every process on the install must run a version that knows the holds it uses: an older one does not read the install hold, and one that predates project and item holds admits past them.

## Configure GitHub event starts

Every webhook route (`/webhooks/github` and `/webhooks/sources/:sourceInstanceId`) accepts bodies up to **32 MiB (33,554,432 bytes)**, inclusive. A larger body receives HTTP **413** before its signature is checked, including a streamed delivery without `Content-Length`. Archon stops reading at the limit and creates no receipt or workflow start. Other API routes do not have this limit.

GitHub event starts use the GitHub source plugin. Archon carries it: name it in a source's file as `"module": "archon:github"`, as below. There is nothing to install or build, on a release binary, Homebrew or a source checkout, and it does not require the GitHub chat adapter. A binding [a read serves](#what-a-delivery-starts) needs the server's forge credential, as any [`archon forge`](/reference/cli/#forge) read does. A release binary carries the plugin of its own version, and a source checkout runs it from source, so it always matches the engine that loads it, also after an upgrade. An `archon:` name this Archon does not carry fails to load, naming the ones it does.

A `module` can instead be the absolute path of a plugin file, such as your own source plugin, or a GitHub source plugin you built: from a source checkout, `bun run --cwd packages/adapters build:github-source-plugin` writes `packages/adapters/dist/github-source-plugin.mjs`, which loads outside the Archon source tree. A file named by path stays as you built it when you upgrade Archon: rebuild it, copy it over the file your source names and restart the watchers that loaded it, or name `archon:github` instead. A GitHub source plugin you built from 0.20 or earlier reads its bindings from inside its `config`, so it does not load on this Archon: build it again, or name `archon:github`. A path to `source-plugin.ts` in the same source checkout the engine runs from needs no rebuild, only the restart.

Set `WEBHOOK_SECRET` for the server process (the source's `webhookSecretEnv` names it; a source that [receives no webhooks](#without-a-webhook) needs none), and set `ARCHON_TRIGGER_HOST` to the `hostId` the bindings name (`build-host-1` below) so the server starts the runs. Configure GitHub's webhook URL as `https://your-archon-host/webhooks/sources/github-production`. The existing `/webhooks/github` endpoint handles conversation and wait-signaling consumers separately.

An event source is one file, and each binding is another. Write the source to a file:

```json
{
  "version": 1,
  "sourceInstanceId": "github-production",
  "module": "archon:github",
  "config": { "version": 1, "host": "github.com", "webhookSecretEnv": "WEBHOOK_SECRET" }
}
```

This binding starts `review-pull-request` when a pull request is opened against `main` in `acme/widgets`:

```json
{
  "version": 1,
  "binding": {
    "bindingId": "widgets-pr-review",
    "hostId": "build-host-1",
    "runAsUserId": "2a568f73-e217-40ca-b17d-a784d19fd43a",
    "resource": "github:acme/widgets:review",
    "overlap": "queue",
    "launch": {
      "cwd": "/srv/archon/widgets",
      "workflowName": "review-pull-request",
      "inputs": {},
      "isolation": { "kind": "default" }
    },
    "selector": {
      "kind": "pr.lifecycle",
      "actions": ["opened"],
      "repository": { "host": "github.com", "path": "acme/widgets" },
      "predicates": [{ "field": "pr.base.branch", "equals": "main" }]
    },
    "inputMapping": {
      "pull_request_number": { "source": "field", "field": "subject.number" },
      "repository": { "source": "literal", "value": "acme/widgets" }
    }
  }
}
```

Add both, then see what the install watches:

```sh
archon event source add github-source.json
archon event add widgets-pr-review.json
archon event list
```

#### A pack's event bindings

For the event bindings a workflow pack declares, write no file. [`archon pack bindings --apply`](/reference/cli/#apply-a-packs-bindings) registers them, with the source they need:

```sh
archon pack bindings <pack> --repo github.com/acme/widgets --labellers <login,...> --apply --dry-run --run-as <user-id>
archon pack bindings <pack> --repo github.com/acme/widgets --labellers <login,...> --apply
archon trigger check
```

On an install with no source that can take them, it adds one named `github` that polls every 60 seconds and needs no webhook. Polling does not see every event a pack may bind, such as an issue that is edited or reopened: [What a delivery starts](#what-a-delivery-starts) lists those that need a webhook. Run it again with another `--repo` to add a repository to the same source. After a pack update, run it again without `--labellers`: what you set stays.

You choose which of them run. Turn one off with `archon event remove <binding-id>`: later applies leave it out and print the command that registers it again. A binding a pack update adds is registered, and the output names it as new.

A running server or `archon workflow wake --watch` uses the bindings on its next pass, and its reads need a GitHub credential. Add the label after that pass: one [already on an issue](#label-an-issue-or-pull-request-without-a-webhook) when a binding is first read starts nothing.

### Change event sources and bindings

Archon keeps each source in `ARCHON_HOME/events/sources/` and each binding in `ARCHON_HOME/events/bindings/`, one JSON file each. You can change them with [`archon event`](/reference/cli/#event) or in an editor. Every watcher (`archon workflow wake --watch`, the [installed wake job](/reference/cli/#workflow-wake) and `archon serve`) reads the files at the start of each pass and uses what changed. Nothing needs a restart, except new code in a plugin file named by path and a new value in an `.env` file.

- **What is yours and what a pack writes.** A binding file has two parts. `binding`, with `pack` beside it, is what `pack bindings` generates. `settings` is what you chose: `label` replaces the label the binding starts on, and `labellers` limits who starts it by adding the label. `archon pack bindings --apply`, and `archon event add` with a newer generated file, replace the first part and keep `settings`. An apply leaves a `binding` you edited by hand as it is and names it, with the command that drops the edit, so prefer a setting where there is one. Set them with `archon event set <binding-id> --label <name> --labellers <login,...>` and drop them with `--no-label` and `--no-labellers`. A source's file, with its `observe` interval, is wholly yours: `archon event source set <id> --every <seconds>`.
- **A file that does not load** stops nothing else. `archon event list`, [`archon trigger check`](/reference/cli/#trigger-check), `archon workflow attention` and the watcher's own output name the file, the field and the fix. A watcher that had loaded an earlier version keeps running that one until the file loads or is removed. A watcher that starts while the file is broken leaves it out and runs the rest. While a watcher still runs an earlier version, `archon event list` says which one. The commands check an edit with the source's plugin first, and write nothing when it does not load.
- **What a change does to what was seen.** Receipts are kept by source id, binding id, repository and label. A binding you add, or one whose label you change, is [seen for the first time](#label-an-issue-or-pull-request-without-a-webhook): what is already there starts nothing. Any other change reads the source again at once and starts nothing twice.
- **The name of a file means nothing.** The ids inside it identify it, so a file you rename is the same binding. Two files with the same ids are both refused.
- **Is a change in use?** `archon trigger check` waits up to two passes for the running watchers, then fails and names each watcher that runs another set, with the files that differ. Each watcher records what it runs in `ARCHON_HOME/event-watchers/`.

A key at the top of a file that this Archon does not know is reported by `trigger check` and otherwise ignored, so a file a newer Archon wrote still loads. A key it does not know inside `binding`, `settings` or `observe` is refused, because ignoring a limit there could let more people start work.

The maintained GitHub source plugin supports issue and pull-request lifecycle events, issue or pull-request label changes, comments created on an issue or pull request (`comment.changed` with action `created`, from GitHub's `issue_comment` event), pull-request reviews submitted or dismissed (`review.changed` with action `submitted` or `dismissed`, from GitHub's `pull_request_review` event), check-run changes, and commit-status changes. It also builds two events no webhook carries: [`checks.settled`](#wait-for-a-commits-checks-to-settle), when an observed pull request's checks have all finished, and [`branch.checks.settled`](#wait-until-a-branch-is-green), when an observed branch has settled green. A label change carries who made it, as the `label.actor.id` and `label.actor.login` fields, and a comment carries `comment.id`, `comment.author.id` and `comment.author.login`; the comment's text is not part of the event. A review carries `review.id`, `review.state` (`approved`, `changes_requested`, `commented`, `dismissed`, or `unknown` for a state the event vocabulary does not name), GitHub's own `review.nativeState`, the commit it was made on as `review.commit`, and `review.author.id` and `review.author.login`; its text is not part of the event. A selector can restrict a review event with a `review.state` predicate, and a label event to who made the change with a `label.actor.login` predicate (`equals` or `in`). Logins compare without regard to case, as the forge treats them, and an event with no actor login matches no such predicate. The `labellers` setting adds one after the binding's own predicates, so only the logins it names start work on the install by labelling; [`archon pack bindings --labellers`](/reference/cli/#pack-bindings) sets it on each label binding it writes. Subscribe the GitHub webhook to **Pull request reviews** to receive them. Selectors match an exact event kind and one of the configured actions. They can also restrict the repository, the issue or pull request (`subject`, a kind and a number), and the predicates supported for that event kind. A `subject.kind` predicate (`issue` or `pr`) restricts any event that has a subject to issues or to pull requests. Input mappings copy a supported event field or supply a typed JSON literal. A required field that is unavailable rejects that binding instead of inventing a value.

The plugin authenticates the raw payload using the configured shared secret. The server validates its resolved receipt, verifies for a new delivery that the configured run-as users exist, and commits the receipt before returning success. Preparing and starting the run happen after the response, so a slow workflow never delays GitHub's delivery. An invalid signature creates no trusted receipt. A signed source event does not select the Archon user who runs the workflow. Every binding must name an authorized `runAsUserId`. The optional GitHub event actor remains provenance and never becomes an Archon credential selector.

On the first verified delivery, Archon records the source instance, delivery ID, verified-content digest, selected binding ID and revision, resolved inputs, and launch intent. GitHub signs a delivery's body and not its `X-GitHub-Delivery` id, so the recorded delivery ID is the body's own digest, `payload:<sha256>`: a captured delivery sent again is a replay, under its own id or a new one. Replaying the same delivery reuses the original receipt and binding snapshot; changed or newly added bindings do not create starts for that delivery. Editing a binding does not turn an old delivery into a new start, with one exception: a binding rejected before its start was recorded (`rejected_by_source`) is evaluated again through its current mapping, so fixing what the refusal names and redelivering the delivery starts it once. See [When nothing follows a run](#when-nothing-follows-a-run).

GitHub does not automatically redeliver every failed webhook. Check delivery status in GitHub and use GitHub's explicit redelivery or your reconciliation process after a transport or processing failure. Archon retains safe receipt and disposition data for inspection; it does not retain the raw webhook body as a trigger archive.

### What a delivery starts

A delivery that Archon can check with a read of GitHub starts nothing by itself. It says what may have changed, and the source reads that now, with the same read its poll makes. What the read shows, not what the delivery says, starts the stage, so the same change starts it once whether the delivery or the poll comes first, and who added a label comes from GitHub's own label event.

| Event | Started by |
| --- | --- |
| `label.changed`, `added`, on a binding that names a repository and a `label.name` | The read: the open issues and pull requests that carry the label |
| `issue.lifecycle`, `opened`, on a binding that names a repository | The read: the repository's newly opened issues |
| `check.changed` with a wake on `check.revision` | The read: the checks at each waited commit |
| `checks.settled` or `branch.checks.settled` with a wake | The read, which any completed check or commit status brings on |
| `review.changed` with a wake on `review.commit`, and no `item` or one mapped from `subject.number` | The read: the reviews of each waited pull request |
| Everything else, such as a comment, a push to or closing of a pull request, a removed label, and a review or check no wait is for | The signed delivery |

A source that receives deliveries and has a binding a read serves must declare `observe` in its file, beside `sourceInstanceId` and `config`. Without it the bindings a read serves do not load, and their fault names the fix: `archon event source set <id> --every 180`. The bindings that start from their deliveries still run. Taking `observe` out of a source whose bindings need it is the source's own fault, so a running watcher keeps the source as it was. The deliveries make the reads prompt, so the poll can be slow. It finds what a lost delivery missed:

```json
"observe": { "everySeconds": 180 }
```

- **When the read happens.** Deliveries about the same thing within two seconds cause one read. A delivery that arrives during a read causes one more after it. When the thing a delivery named is still there to read, such as a wait not yet met, it is read once more three seconds later, since GitHub can answer before it shows a change it has just announced. A label starts its stage, and a last check wakes its wait, a few seconds after the delivery.
- **What is read.** Only the open waits about the commit or branch, or on the pull request, in the delivery's repository, or the label or opened issues it names. A delivery about nothing the install waits for reads nothing. A wait past its deadline is read too when a delivery names it.
- **A wait that opens** is read once, right away: its checks may have finished already, and then no delivery follows. One read wakes a wait once, however many finished checks or reviews it shows. The stage it starts sees them all, so when that stage waits again at the same commit, only a check or review that came after the read wakes it.
- **Which process reads.** The server that takes the delivery stores what changed in the database, and every process that observes the source hears it within a second: that server, and [`workflow wake --watch`](/reference/cli/#workflow-wake) on any machine that shares the database. When several observe, each makes the read, and one of them starts the stage. A process that is down or [pausing after a rate limit](#without-a-webhook) misses it, and its next poll covers it. A process observes on deliveries only after its first poll. The wake job needs no webhook secret.
- **What a read cannot show.** A label added and removed before the read, or added to a closed issue or pull request, starts nothing. The label's id is not read, so a binding that maps `label.id` is refused.
- **What you see.** The delivery's own receipt lists such a binding as `unmatched` with `left_to_read`, and the start is on a second receipt whose delivery id begins `observe:`. A server logs `source_observe_event` for each such read. `workflow wake --watch` prints `observe <source> (event)`. The bindings that start from their deliveries are listed as not observed, each with the reason and `it starts from its signed delivery`.

### Start on a pull request's head

A stage that reviews a contributor's pull request works on the pull request's head. Add `"checkout": "pr-head"` to a GitHub source binding whose selector matches only pull requests: a `pr.lifecycle`, `review.changed` or `checks.settled` selector, one whose `subject` is a pull request, or one with a `subject.kind` predicate that admits only `pr`, such as a label binding for `factory-review` with `{ "field": "subject.kind", "equals": "pr" }`. Leave `launch.isolation` as `{ "kind": "default" }`, and do not combine it with `wake.checkout`: a binding takes one checkout. The plugin refuses a binding with any of these when it loads.

When Archon prepares the start, it reads the pull request's head through the forge's [`pr.head`](/reference/forge/#pinned-merges-failed-check-reruns-and-reviews) with the run's own forge credential, before the start takes a slot. The run then works in a worktree of its own with a detached HEAD at that commit, fetched through the ref the forge named, so it reads a pull request from a fork the same way as one from a branch of the repository. The checkout is on no branch and nothing in it tracks the contributor's branch, so an ordinary `git push` from it sends nothing there. It is not a sandbox: a node that runs `git push` with an explicit refspec and a credential that can write to the head repository can still push. Write to the pull request through the forge instead. The worktree's record names a generated branch, `archon/task-<workflow>-<run id>`, which only holds the commit and is never checked out. Concurrent starts on one pull request each get their own checkout.

The run records the pull request, the commit and the ref as `metadata.pr_head`, and `archon workflow runs --item <key> --json` and `item()` in `archon:script` show them as the run's `prHead`. The record is never updated: when the contributor pushes again, the run still names the commit it read, so a later stage can tell that the head moved since. A head that moved so far that the commit is gone from the ref before the run's worktree is cut fails the run before its first node with `pr_head_missing`; start it again.

A start never falls back to the base branch. When the forge cannot answer (its plugin does not advertise `pr.head`, the pull request does not exist, or the forge cannot be reached), the start is refused before admission, with `checkout_refused`, and `archon trigger inspect <receipt-id>` shows the forge's reason and remedy under `forgeRefusal`. `archon workflow restart` refuses such a run as `pr_head`, since a restart cannot read the head again; start it again from its binding. A pack declares it as `checkout: pr-head` on its [event binding](/reference/workflow-language/#pack-bindings), which `archon pack bindings` writes into the binding's file.

## Start a stage when what an item waits for happens

A stage that has to wait for something outside Archon, such as a change's checks finishing or a review arriving, ends instead of sleeping. It says what its item now waits for as [waits](/reference/workflow-language/#waits-what-an-item-waits-for-outside-archon) in its result. The run completes: it releases its agent session, its capacity slot and its claim on the checkout. The source reads the forge for it when [a delivery says something changed](#what-a-delivery-starts), and on its poll. Its worktree is released as any completed run's is, unless the stage the wake starts takes that checkout (`wake.checkout: waiting-run`, below). When the event arrives, a GitHub source plugin binding with `wake` starts the next stage on the item.

A host stage that reads a change's checks and reviews, and ends waiting when they are not in yet:

```yaml
name: host
description: Read the change's checks and reviews; wait for the ones still coming
inputs:
  item: { required: true }
  land_on: { required: true }
  answers: {}
  head: {}
  checks: {}
  waited: {}
returns: { node: read, outcome: verdict, waits: waits }
nodes:
  - id: read
    prompt: |
      Read the checks and reviews on the change at commit $INPUTS.head. If any is still
      running or expected, leave verdict 'waiting' and say what you wait for.
    output_format:
      type: object
      properties:
        verdict: { type: string, enum: [clear, blocked, waiting] }
      required: [verdict]
```

The engine adds `waits` to the node's output schema. A run that ends with checks still running at the head leaves:

```json
{
  "verdict": "waiting",
  "waits": [
    { "event": "checks", "about": "<full head commit id>", "subject": null, "within_minutes": 60 },
    { "event": "review", "about": "<full head commit id>", "subject": { "kind": "pr", "number": 7 }, "within_minutes": 240 }
  ]
}
```

A [run-ended binding](#start-a-stage-when-a-run-on-an-item-ends) starts `host` the first time, when the build ends, in the checkout the build left. Two more bindings in the pack wake it, one for the commit's checks and one for a review, each naming the field of the event that must equal the wait's `about`. They carry what the first start gave `host` from the run that left the wait:

```yaml
bindings:
  host-after-build:
    workflow: host
    resource: host
    overlap: queue
    run_ended: { workflow: build, outcome: ready, checkout: ended-run }
    inputs:
      item: { input: item }
      land_on: { input: land_on }
      answers: { item: answers }
      head: { result: /head }
  checks-done:
    workflow: host
    resource: host
    overlap: queue
    event:
      kind: checks.settled
      actions: [settled]
    item: { field: subject.number, prefix: pr- }
    wake: { workflow: host, wait: checks, about: checks.revision, checkout: waiting-run }
    inputs:
      item: { input: item }
      land_on: { input: land_on }
      answers: { item: answers }
      head: { event: checks.revision }
      checks: { event: checks.result }
      waited: { wait: true }
  reviewed:
    workflow: host
    resource: host
    overlap: queue
    event:
      kind: review.changed
      actions: [submitted, dismissed]
    item: { field: subject.number, prefix: pr- }
    wake: { workflow: host, wait: review, about: review.commit, checkout: waiting-run }
    inputs:
      item: { input: item }
      land_on: { input: land_on }
      answers: { item: answers }
      head: { event: review.commit }
      waited: { wait: true }
```

A wake binding reads, besides the event's fields and the met wait:

- `{ input: <name> }`: an input of the run that left the met wait (the wait's `runId`), not of the latest run on the item. `wake.workflow` must declare `<name>`: `archon pack bindings` and `archon validate workflows` refuse a binding that reads an input it does not declare, naming the binding and the input. A binding file written by hand, or left stale, is checked when its event arrives, not when the source loads, against the definitions the waiting run ran with (not the project's branch as it is now): it is recorded `rejected` with the same message, the wait stays open for a later event, and the refused start is recorded on the waiting run, so attention lists it. Only a binding that reads `{ input }` is checked; one that maps event fields or `{ item: answers }` alone reads no workflow. The read is the run's own value, so `host` started again gets the `item` and `land_on` the first start gave it. A wake binding has no `{ result }` mapping: the waiting run's returned value stays on its record (`terminal_record.returns.value`), but a wake start does not read it, so give the stage what it needs as an input instead.
- `{ item: answers }`: every decision on the item, as [an asks-settled binding passes them](#start-a-stage-again-when-its-asks-are-answered), read when the event arrives.
- `wake.checkout: waiting-run`: the start works in the checkout the waiting run recorded when it completed, as [`checkout: ended-run`](#work-in-the-checkout-the-ended-run-left) does for an ended run. Leave `isolation` out; the engine picks the lane. The recorded checkout is the branch and commit the waiting run ended on, in the worktree that holds them: the run's own, or for a run that worked on a copy of another run's checkout (`mutates_checkout: false`), the one it was given. Here `host` ran on the build's checkout, so the woken `host` works on the build's branch at that commit. A run records its checkout when it completes only when its own pack declares a wake binding on it with `checkout: waiting-run`, and a worktree of its own is then kept from release while it waits, and cleanup keeps the recorded worktree while the wait is open; a run whose waits only event-field wakes follow releases its worktree as before. A wake binding with `checkout` in a file written by hand, outside the waiting workflow's pack, finds no recorded checkout and is refused.

When one of these cannot be read, because the waiting run was deleted, its worktree is gone or it recorded no checkout, the binding is recorded `rejected` with why, nothing starts and the wait stays open, so a later event can still meet it. The refused start is recorded on the waiting run, where `archon workflow get <run-id>` and the item read show it. The item stays `waiting` while the wait is open, and lists the wait as `overdue_wait` once its deadline passes; if the wait closes with nothing after it, `archon workflow attention` lists the item as `stopped` with the refusal, so the item does not stop unseen. A wake refused this way recorded no start, so `archon trigger retry` does not apply to it, and by the time the stop shows, its wait has closed, so no event meets it again; the text says so and to start the stage by hand with `archon workflow run` on the item.

Here the next stage is `host` again: it reads the change once more, and either ends with a verdict or waits again. A stage can as well start another workflow. `{ wait: true }` carries the met wait, and its `runId` names the run that left it: `archon workflow get <runId> --json` shows what that run returned, at `terminal_record.returns.value`. A [`result_of: host`](/reference/workflow-language/#reading-an-earlier-runs-result) input is not the same read: it takes the latest completed `host` run on the item when the stage starts, which is a newer run than the waiting one when `host` completed again while the start waited for its slot. [`archon pack bindings`](/reference/cli/#pack-bindings) writes each wake binding as an event binding file, with `wake` as `{ "workflow", "wait", "about": { "field" }, "input", "inputs", "checkout" }`: `input` names the input that gets the met wait, and `inputs` holds the reads from the waiting run and its item. The start is on the item of the wait it meets. A review names its pull request. Here the items are keyed `pr-<number>`, so `reviewed` maps that `item` and only a wait on that item can be woken: another pull request with the same commit wakes nothing here. Settled checks are read through a pull request and name it, so `checks-done` maps its `item` the same way. `{ wait: true }` passes the met wait to the stage as `{ event, about, subject, workflow, runId, waitingSince, deadline }`; the started workflow declares that input.

When the items are keyed by their issue (`issue-12`, whose change is pull request 34), the review does not name the item. Leave `item` out of the review binding (and the `checks-done` binding), and have the stage name the pull request as the wait's `subject`: `{ "event": "review", "about": "<head>", "subject": { "kind": "pr", "number": 34 }, ... }`. A binding that maps no item, on an event that names its subject, matches only an open wait whose `subject` is the event's, and starts on the wait's own item, `issue-12`. A review of pull request 35 at the same commit finds no such wait and is recorded `unmatched`, and so does a review of pull request 34 in another repository, such as a fork, when the binding's selector names no `repository`. The stage states the subject; the engine does not take it from the item's links, since an item can have had more than one change.

What the engine holds to when the event arrives, from a read or a delivery:

- **The wake is decided when the event is recorded.** The plugin reads the `about` field and hands it on; it compares nothing. In the transaction that records the delivery, the engine looks for an open wait of `wait.workflow` named `wait` whose `about` is exactly that value, on an item of the project the binding's `launch.cwd` is in, and on the binding's mapped item when it maps one. A remote of the `launch.cwd` checkout must also point at the event's repository (any remote, also one written with an address the forge's plugin declares as an [alias](/reference/forge/#executable-protocol), such as `ssh.github.com:443` for `github.com`), since a pull request's number, a commit or a branch name does not say which repository it is in (a fork shares its commits and `main` with upstream): an event from another repository meets no wait and is recorded `unmatched`, naming the repository. When the event names its subject, a wait that names a subject must name the same one, and when the binding maps no item only such a wait matches. An event that names no subject, such as a check, meets only a wait that names none. A match closes the set as met and writes the start on its item. A binding whose field is missing or empty is recorded as `rejected`.
- **Once.** A redelivery of the same delivery is a replay and starts nothing. Another delivery for the same set finds it met and is recorded `unmatched` with `no open wait 'checks' about '<commit>' from 'host' in <host>/<owner>/<repo>` (with the item and the pull request before the repository when the binding maps an item or the event names one). Two deliveries that arrive together start one stage.
- **A commit the waits no longer name starts nothing.** A later completed run of `host` on the item replaces its open waits with its own. After that, a check or review of the older commit, however late or however GitHub marked it, finds no open wait about that commit and is recorded `unmatched`, naming the wait it looked for. The engine compares the event with the open waits only; it does not read the forge's current head. A push to the pull request alone replaces nothing: until a run of `host` ends with waits about the new commit, an event about the old commit still meets the old waits. Bind a stage on the pull request's `pr.lifecycle` event with action `head_updated` (the GitHub source plugin's name for GitHub's `synchronize` action) when a push should end what the item waited for.
- **No event by the deadline raises attention.** An open set past any of its waits' `within_minutes` is listed by `archon workflow attention` as an `overdue_wait` item with ref `wait:<run-id>`, naming what the item waits for and since when. It stays open, and a late event still meets it. Withdraw it with `archon workflow withdraw --ref wait:<run-id>`, or run `host` on the item again. `archon workflow runs --item <key>` lists the item's open waits under `Waiting for` before and after the deadline.
- **An event without an item cannot choose between items.** When a binding maps no item (a check) and open waits on two items of the project match its event, nothing starts and the receipt is `rejected`, naming both items. A binding that maps an item only ever reaches the wait on that item.

An event that arrives while the waiting stage is still running finds no open wait, because the waits open only when the run completes. A wait [a read serves](#what-a-delivery-starts) does not lose it: the source reads what the wait names when it opens. An event that starts from its delivery is recorded `unmatched`, and if no later one follows, the set goes overdue and appears in attention.

### Wait for a commit's checks to settle

A `checks.settled` event says that a pull request's checks at the commit a wait names have finished. It names the pull request as its subject, and carries the commit as `checks.revision` and the combined result as `checks.result`: `green`, `red` (a check failed, was cancelled or timed out), `gated` (a check concluded asking for someone's action), or `unknown`. A stage that waits for a change's checks is woken once, when they have all finished, rather than once per check. The checks have not settled while a check is pending, while a check the pull request's base branch requires has not reported (GitHub's rulesets and classic branch protection, matched by check name), or while a GitHub Actions run on the commit has not finished or waits for a maintainer's approval to run, since such a run may have reported no check yet. A commit with no checks reported has not settled either, since right after a push none may be registered yet. A forge plugin that does not say whether runs are pending or which checks the base requires, such as one released before settled checks, never settles a commit, and neither does one whose read of the base branch's rules or protection fails or times out, for example for lack of access. On a private GitHub Free repository, where GitHub refuses the rulesets read, the commit settles on classic protection's required checks alone, as [the forge reference](/reference/forge/#github-credentials-and-check-observations) describes. When the source can tell why a wait cannot settle, such as a failed policy read, `workflow wake` names that reason instead of leaving the wait silently overdue, and the server records it in its `source_observe_unserved` log. A commit that never settles for another reason, such as one whose runs wait for approval, leaves its wait to go overdue and appear in attention.

Required checks are the guard against a check that has not registered yet. A repository whose base branch requires no checks settles on the checks it can see. Check suites of other apps are not read: GitHub creates a suite for each installed app on every push and leaves it queued for good when the app reports no check, so a queued suite says nothing about checks still to come. There, an external CI that registers its first check only after every other check has finished can settle the commit early; make it a required check to prevent that. Its check is a new state: once it finishes, the commit settles again as a new delivery, which wakes a stage that waited again at that commit.

The wait must be on a pull request: as its `subject`, or as the item the binding's `item` maps from `subject.number`. A wait that names none is reported as not observed. The pull request names the base whose required checks apply; the checks are read at the commit the wait names, so a push after the last check finished does not lose them.

No forge sends this event. The source builds it from a read of the pull request's checks, which a source with [`observe`](#without-a-webhook) makes on its poll and, when it receives webhooks, [right after any check completes](#what-a-delivery-starts). A source that receives webhooks does not load without `observe`. On one that does neither, the bindings never fire and the wait shows as `overdue_wait` in attention once its deadline passes; `archon event list` says of such a binding that nothing starts it, and how to make its source observe.

The first read after the wait opens covers the pull request, so checks that finished before the wait opened, or while the waiting run was still running, wake it then. Without webhooks the wake can lag the last check by up to `everySeconds`; with them it follows in seconds. A settled-check wait is still read after its deadline, for as long as it stays open, so checks that finish late still wake it (below). Each settled state is one delivery: the same checks read again on a later pass, in any order, are a replay and wake nothing, and so is a commit status its reporter posts again with the same result. A rerun registers new check runs, so its settled state is a new delivery that can wake a stage that waited again at the same commit.

To wait for one named check instead, bind `check.changed` on `check.revision` with a `check.unit.name` predicate. Each check is its own `check.changed` event, so a binding without such a predicate wakes the stage on the first check to change.

### Wait until a branch is green

A stage that finds the branch it lands on red has nothing to land onto, and the fix will arrive as a commit nobody can name yet. It ends with a wait about the branch instead of a commit: `about` is `{ branch: <name> }`, and `subject` is `null`, since a branch names no issue or pull request (a wait about a branch that names one is refused at the run's end):

```json
{
  "verdict": "waiting",
  "waits": [
    { "event": "dev-green", "about": { "branch": "dev" }, "subject": null, "within_minutes": 120 }
  ]
}
```

A `branch.checks.settled` binding on `branch.name` wakes it:

```yaml
bindings:
  dev-green:
    workflow: land
    resource: land
    overlap: queue
    event:
      kind: branch.checks.settled
      actions: [settled]
    wake: { workflow: land, wait: dev-green, about: branch.name }
    inputs:
      head: { event: branch.revision }
      waited: { wait: true }
```

The event says that the checks of a branch have settled green. It names no subject, so its binding maps no `item:`, and it carries the repository, the branch as `branch.name`, the commit that was read as `branch.revision`, and `branch.result`. Its wake is about the branch: `wake.about: branch.name` meets only a wait about that branch, never a wait whose `about` is the text `dev`. Whatever commit the head is when it settles green, the wait is met: the first pass that reads the head green wakes it, so a branch already green when the wait opens wakes it on the next pass. A head that moves while the wait is open is read as it is then.

On a branch where changes land faster than its checks run, the head is rarely the commit that settles, so such a wait can stay open while newer commits turn green one after another. Name the commit the branch was red at as `since_commit`, its full id:

```json
{
  "event": "dev-green",
  "about": { "branch": "dev" },
  "subject": null,
  "since_commit": "a4128b47e2783499adebb8f160ace53daa7d79b0",
  "within_minutes": 120
}
```

The newest pushed commit, from that one to the head, whose checks decide then answers for the branch. A commit decides when its checks have settled or one of them has failed; one whose checks still run, were cancelled or never ran leaves the answer to the push before it. So the wait is met by green at that commit or a newer one while the head still runs, never by green at an older one, and not while the head itself has a failed check. `branch.revision` is the commit that answered, which may not be the head. The GitHub plugin looks back through the 15 newest pushes; when none of them decides, the wait stays open until one does. `since_commit` is `null`, or left out by a script, when only a green head may meet the wait, and a wait that is not about a branch may not carry one. `archon workflow runs --item <key>` shows it under `Waiting for`, and as `sinceCommit` with `--json`. A forge plugin that does not declare `checks.commit:since` fails the read, saying to update it.

Green has the same meaning as for [settled checks](#wait-for-a-commits-checks-to-settle): nothing pending, the checks the branch's own rules and protection require included, and no Actions run on the head unfinished or waiting for approval. A head with no checks at all is not green. Only the checks that pushes to this branch ran count: a check of an Actions run that a hand dispatch, a schedule, a push to another branch at the same commit (a release branch cut at the head) or any other trigger started is left out, as is that run's pending state, so a dispatched run that failed does not keep the branch red, and one still running does not hold the wait open. A cancelled run says nothing about the branch, neither red nor green: its checks are left out, and a commit where a workflow's newest run was cancelled does not settle, so the next finished run decides. Checks of other apps and commit statuses carry no trigger and count. This is what [`archon forge`](/reference/cli/#forge) `checks.commit` at `{ kind: branch }` reports, so a stage that reads the branch itself sees the same state. While the commit that answers is red, gated or unsettled nothing is delivered and the wait stays open; it goes overdue and appears in attention past its `within_minutes` like any wait, naming `branch dev`, and is still read on every pass while it stays open.

One read of the branch serves every open wait about it that counts from the same commit, or from none: several runs waiting on `dev` are woken by the same green commit, each on its own item, and each start then queues for its own resource as usual. Each waiting run gets its own delivery of a green state: read again for the same run it is a replay and wakes nothing, while a later run that waits on the branch again, even on the same item and with the head unchanged, is woken by it too. When the branch's rules or protection cannot be read, the wait cannot settle, and `workflow wake` and the server's `source_observe_unserved` log say why; a read that fails, such as for a branch that does not exist or a missing credential, is reported as a failed read.

Wake bindings need the database store and a registered project, as items do.

### Without a webhook

An install that receives no webhooks, such as a laptop or a machine behind NAT with no `archon serve` the forge can reach, can have its check and review waits met by polling the forge instead. A source that receives webhooks makes the same reads, on its poll and [when a delivery says something changed](#what-a-delivery-starts); what follows holds for both. Give the source an `observe` interval:

```json
{
  "version": 1,
  "sourceInstanceId": "github-production",
  "module": "archon:github",
  "observe": { "everySeconds": 60 },
  "config": { "version": 1, "host": "github.com" }
}
```

`everySeconds` is an integer of at least 15. Add its bindings as for a webhook. Leave out `webhookSecretEnv` when the source receives no webhooks; it then refuses every delivery. A source whose plugin cannot observe does not load when `observe` is set.

[`archon workflow wake`](/reference/cli/#workflow-wake) observes on every invocation, and `workflow wake --watch` (what `archon workflow wake schedule install` runs) observes each source once per interval, also while runs it resumed are still running. `workflow wake` runs only the sources that declare `observe`, and needs no webhook secret, so a secret set only for the server cannot stop it. It still loads the others to check them: one that does not load is reported and makes the pass fail, while the rest run. A running `archon serve` observes the same sources on its own timer and logs `webhook_source_observing` with each source and interval at boot. Both read `ARCHON_HOME/events`, so when both run, each makes the reads, and one of them starts the work. `archon event list` shows the watchers that run and when each binding was last read, and `archon trigger check` says when no installed wake job reads the sources that observe.

A pass reads the open waits, the labels the source's bindings name ([below](#label-an-issue-or-pull-request-without-a-webhook)), and the newly opened issues of the repositories its `issue.lifecycle` bindings name ([below](#start-work-on-every-new-issue-without-a-webhook)). When no wait is open and no binding names a label or opened issues, it calls no source and reads nothing from the forge. Otherwise it reads, through your forge plugin and credentials as [`archon forge`](/reference/cli/#forge) does, what each wait's binding is about. It reads in the repository the binding's selector names, or, for a selector that names none, at the project's repository URL. A fork clone registered from its fork, whose bindings name the upstream, is read at the upstream. A wait is read only in repositories its own project owns: the project's repository URL, or one a remote of its checkout points at. So one source can hold the bindings of several projects that wake the same workflow and wait, and a binding for another project reads nothing for this one's waits. A binding that names a repository no remote of its own `launch.cwd` points at is listed under `not observed`, by its binding id, for each open wait it would wake outside that repository. A project checkout whose remotes cannot be read fails the pass, naming the checkout:

- **A check wait**, woken by a `check.changed` binding on `check.revision`: the checks at the wait's commit. Each check becomes the `check.changed` event its webhook would have carried, without the commit's pull requests; a check event names no subject.
- **A settled-check wait**, woken by a `checks.settled` binding on `checks.revision`: the checks of the pull request the wait names, found as for a review wait (below), with the checks its base requires. They are read at the wait's commit. When [they have settled](#wait-for-a-commits-checks-to-settle), the read makes one `checks.settled` event about that commit.
- **A branch wait**, woken by a `branch.checks.settled` binding on `branch.name`: the checks on the head of the branch the wait is about, with the checks the branch requires, counting only the checks pushes to it ran and did not cancel; for a wait with `since_commit`, the checks on the newest commit since that one that decides. Every wait about one branch that counts from the same commit, or from none, shares one read. When [that commit has settled green](#wait-until-a-branch-is-green), the read makes one `branch.checks.settled` event about it.
- **A review wait**, woken by a `review.changed` binding on `review.commit`: the reviews of the pull request the wait's `subject` names. A wait with no subject is read by the pull request its item key names under the binding's `item` mapping from `subject.number` (`pr-7` with prefix `pr-` names pull request 7). Each submitted or dismissed review becomes the `review.changed` event its webhook would have carried. A review not yet submitted is skipped.

For check and review waits, only the bindings that wake an open wait are evaluated, so observing a commit's checks or a pull request's reviews never starts a binding nothing waits on, and an event about another commit than the wait's is not recorded. Label bindings are the exception: they start work with no wait open, as [below](#label-an-issue-or-pull-request-without-a-webhook). Each start is matched as its webhook's would be, on the item the binding maps or by the event's subject, and in addition only against the wait on the item it was observed for. A review a binding maps to `pr-34`, observed for a wait on `issue-12`, starts nothing. An observed event that meets no wait is not recorded, so it is read again on the next pass and meets the wait once the binding can, for example after `item` is dropped from it. The exception is a source that receives webhooks: when another event of the same read has just met that wait, the event is recorded as `unmatched` and does not wake the wait again. Each event that meets a wait is recorded as one delivery of the source per binding and item, with the delivery id `observe:check:<host>/<path>@<commit>:<unit kind>:<unit id>:<phase>:<native result>:<binding id>:<item key>`, `observe:checks-settled:<host>/<path>#<number>@<commit>:<result>:<digest>:<binding id>:<item key>`, `observe:branch-checks-settled:<host>/<path>@<branch>:<commit read>:green:<digest>:<binding id>:<item key>:<waiting run id>` (the digest, in both, is a sha256 of each check run's id and native result and each commit status's case-folded context and result) or `observe:review:<host>/<path>#<number>:<review id>:<submitted|dismissed>:<binding id>:<item key>`, and the engine matches it against the waits exactly as it matches a webhook's. The same state observed again for the same binding and item (for a branch wait, and waiting run) is a replay and wakes nothing, so a completed check or a review wakes an item's wait at most once per binding, even when the stage it woke ends waiting at the same commit again. A wait that opens later on another item, or for another binding, is a new delivery. A check that had already completed, or a review already submitted, when the wait opened wakes it on the first read. The engine refuses a source's read of a commit no open wait is about, of a branch no open wait is about, of a branch since another commit than the one a wait on it counts from, or of a pull request no open wait names as its subject or, for a wait with no subject, its item key ends with. It also refuses a read in a repository the wait's project does not own.

A poll does not read a wait whose deadline has passed, with one exception: a wait woken by `checks.settled` or `branch.checks.settled` is still read on every pass while it stays open, because no webhook delivers that event, so reading is the only way a late one can still meet the wait. (A delivery that names an overdue wait has it read, whatever its event.) The GitHub plugin says so of these bindings when it loads; any other overdue wait is not passed to the plugin at all. Such a wait is still `overdue_wait` in attention, and withdrawing it or a later run's waits end the reads; a commit that never settles, such as one whose runs wait for approval, is read until then. Every other wait stays open too, so attention still lists it, a late event still meets it, and withdrawing it still closes it. The observe line of the source whose binding wakes it names it once per process: `deadline passed at <time>; polling stopped`. An active target costs about `3600 / everySeconds` logical reads an hour. One logical read is one commit, branch, pull request, or label the pass asks for; a branch read since a commit reads several commits, and resolving the repository and a plugin's retries can be more HTTP requests than that. With the GitHub plugin, a request whose answer has not changed [costs no primary quota](/reference/forge/#observe-reads-cost-no-quota-when-nothing-changed). Label reads are separate, and `reads` includes them. A `rate_limited` or `unavailable` read pauses that whole source, wait reads and label reads together, from the longer of its interval and 60 seconds, doubling up to 15 minutes. The next pass that is not one of those failures returns to the interval. The pause is forgotten when the process exits.

A read that fails, such as a deleted commit or a repository the credential cannot see, is reported for its waits, and the other waits are still read. Any other wait the source binds is reported as not observed, with the reason: a wake binding of another kind, a review wait with no subject whose item key names no pull request, a project with no repository URL, a repository on another forge host, or a binding that matches the waited event but cannot start on it, such as an input mapped from a field the event lacks. `workflow wake` prints both on its `observe` line; a server logs `source_observe_failed` for a failed pass and `source_observe_unserved` once per process for each wait it cannot observe.

`workflow wake --watch --json` writes `{"ok":true,"action":"wake","observe":[{"source":…,"everySeconds":…}]}` when it starts, and one `observe` line for each pass that read waits, labels or opened issues, or that has bindings to report as not observed (see the [CLI reference](/reference/cli/#workflow-wake)). When handing on the starts it recorded starts a run, it writes a line for the host that names each run under `startedRuns`. A stage start whose host could not be drained stays pending: the binding's host is [one this install drains](#the-installs-trigger-host), so the next wake pass drains it again, in the same watch, in one started after it or in a one-shot `workflow wake`. The failure line names `archon trigger drain --host <id>` to do it at once. A start the drain refused is not pending: the line names it with the command that starts it again.

### Label an issue or pull request without a webhook

On the same install, putting a label on an issue or a pull request can start a workflow on its item. Give the observing source a `label.changed` binding that names the repository and the label:

```json
{
  "bindingId": "factory-intake",
  "hostId": "laptop",
  "runAsUserId": "2a568f73-e217-40ca-b17d-a784d19fd43a",
  "resource": "github:acme/widgets:intake",
  "overlap": "queue",
  "launch": {
    "cwd": "/srv/archon/widgets",
    "workflowName": "take-issue",
    "inputs": {},
    "isolation": { "kind": "default" }
  },
  "selector": {
    "kind": "label.changed",
    "actions": ["added"],
    "repository": { "host": "github.com", "path": "acme/widgets" },
    "predicates": [{ "field": "label.name", "equals": "factory" }]
  },
  "inputMapping": { "issue": { "source": "field", "field": "subject.number" } },
  "item": { "field": "subject.number", "prefix": "issue-" }
}
```

Each pass lists every open issue and pull request in the repository that carries the label, and keeps those the binding's selector can match. For an item that is new to the list or changed since the last pass, it reads when the label was last added, by the forge's own label event (the [`workitem.label.added`](/reference/forge/) operation); for an unchanged one it reuses the answer it read before (see the request cost below). The event becomes the `label.changed` event a webhook would have carried, with action `added`, the label's name (its forge id is not read, so `label.id` is empty), and who added it as `label.actor`. It is recorded as one delivery with the id `observe:label:<host>/<path>#<number>:<label event id>:<binding id>`, and starts the binding, on the item its `item` mapping names, as a webhook delivery would. The item key is not part of the id, so correcting a binding's `item` mapping does not start an add already recorded. A `label.name` predicate with `in` reads each label it names. A `label.actor.login` predicate is applied to the observed add's actor, so an add by anyone it does not name starts nothing and leaves no receipt.

A binding observes the subjects its selector matches, as a webhook delivery would: a `subject.kind` predicate (`issue` or `pr`) limits it to one kind, a `subject` to one item, and a selector with neither observes both issues and pull requests. An item the selector rules out costs no label-event read. A binding for labelled pull requests, such as a review a maintainer starts on a contributor's change, selects the kind and keys its item by it:

```json
"selector": {
  "kind": "label.changed",
  "actions": ["added"],
  "repository": { "host": "github.com", "path": "acme/widgets" },
  "predicates": [
    { "field": "label.name", "equals": "review" },
    { "field": "subject.kind", "equals": "pr" }
  ]
},
"item": { "field": "subject.number", "prefix": "pr-" }
```

The example binding above names no kind, so it would also start on a labelled pull request, on the item `issue-<number>`; add `{ "field": "subject.kind", "equals": "issue" }` to keep it to issues.

- **Labels already there start nothing.** The first pass that sees a binding's label records every item that already carries it, and starts none of them. Only a label added after that pass starts work: an item that was closed during the first pass and is reopened later with its old label starts nothing, because its label was added before the binding was first seen. The forge's time of the add is compared with this host's time of the first pass, so an add within the two clocks' skew of it can fall on either side. A binding whose `bindingId`, repository or label changes is seen for the first time again. A first pass in which some reads failed still records the binding and label as seen, with the pass's start as the cutoff: an item it could not read is compared with that time once it reads, so a label it already carried starts nothing, and a label added to any item after that pass began starts work.
- **Once per add.** The same add observed again is a replay and starts nothing. Removing the label and adding it again is a new label event, so the next pass starts the binding again. A remove and re-add within the same second as an update a pass already saw can leave the item's `updatedAt` unchanged; that re-add stays unseen until the item next changes.
- **Observation sees state, not history.** A label added and removed between two reads is never seen and starts nothing, also on an install that receives webhooks.
- **Starts past the limit queue.** Each start is an ordinary binding start, so [`concurrency.runs`](/reference/configuration/#run-limit) and the binding's resource and overlap decide when it runs.

**Request cost.** Each pass lists the open items that carry each label a binding names, and reads the label events of an issue or pull request the selector admits only when it is new to the list, its `updatedAt` changed since the last pass of the same process (a label added or added again, a comment, an edit), or its last read found no add event for the label, which the forge can record after the list shows the label. With the GitHub plugin, a list takes one request per 100 labelled issues and pull requests, plus one more, because it stops at the first page with fewer than 100: `floor(items / 100) + 1` requests. Reading one item's label events costs the same per 100 events on that item. A long-running `archon serve` or `workflow wake --watch` whose labelled items are unchanged makes only the list requests, `list requests x 3600 / everySeconds` an hour: 100 labelled items at `everySeconds: 60` make 120 an hour, not 6000, and with the GitHub plugin a list that has not changed costs no primary quota. The first pass after a process starts, and each one-shot `workflow wake`, also reads the label events of every labelled item the selector admits: at least one request per item, and more for an item with more than 99 events. A forge plugin that does not return `updatedAt` on `workitem.list` costs that on every pass. The same forge token serves every other forge read and write on the install, so a rate limit spent here fails checks, reviews and merges too.

The source reports a label binding it does not observe, with the reason: a binding with no `added` action, one with `wake`, one that names no repository or no `label.name`, or one on another forge host. On a source with `webhookSecretEnv`, such a binding [starts from its signed delivery](#what-a-delivery-starts), and the reason says so. `workflow wake` prints each as `not observed: binding <id>: <reason>` on every pass, even when the source has nothing else to observe; a server logs `source_observe_unserved` once per process. A binding that cannot be observed reads nothing from the forge. The engine refuses a source's list of a label no binding of it names, and its read of an issue or pull request that list did not return, or returned as the other kind.

Your forge plugin must support `workitem.label.added`. An installed plugin released before it answers `unsupported_op`, and each pass reports that failure for the binding.

### Start work on every new issue without a webhook

On the same install, every newly opened issue can start a workflow on its item, such as a triage stage. Give the observing source an `issue.lifecycle` binding with the action `opened` that names the repository:

```json
"selector": {
  "kind": "issue.lifecycle",
  "actions": ["opened"],
  "repository": { "host": "github.com", "path": "acme/widgets" }
},
"inputMapping": { "issue": { "source": "field", "field": "subject.number" } },
"item": { "field": "subject.number", "prefix": "issue-" }
```

The rest of the binding is as in the label example above. Each pass lists the repository's open issues created since the binding's cutoff (the [`workitem.opened`](/reference/forge/) operation). Each becomes the `issue.lifecycle` event a webhook would have carried, with action `opened` and state `open`, and who opened it as the receipt's actor. It is recorded as one delivery with the id `observe:issue-opened:<host>/<path>#<number>:<binding id>` and starts the binding on the item its `item` mapping names.

- **Issues already there start nothing.** The first pass that sees the binding records its cutoff, the time that pass began, and reads no issues. Later passes list only issues created at or after it. As with labels, the forge's creation time is compared with this host's time, so an issue opened within the two clocks' skew of the first pass can fall on either side. A binding whose `bindingId` or repository changes is seen for the first time again.
- **Once per issue.** An issue listed again, by a later pass or by a process started after a restart, is a replay and starts nothing.
- **Pull requests are not issues.** A pull request never starts an `issue.lifecycle` binding.
- **Observation sees state, not history.** Only open issues are listed, so an issue opened and closed between two passes is never seen and starts nothing.

**Request cost.** With the GitHub plugin, a list takes one request per 100 issues it returns, plus one: it reads newest first and stops at the first issue created before the time it lists from. A running watch lists from the start of its last pass that had no failure, less ten minutes for clock skew and for an issue the forge lists a little after creating it; an issue read twice is a replay. The first pass after a process starts, and each one-shot `workflow wake`, lists every open issue created since the cutoff.

The source reports an `issue.lifecycle` binding it does not observe, with the reason: one without the `opened` action, one with `wake`, one that names no repository, or one on another forge host. On a source with `webhookSecretEnv`, such a binding [starts from its signed delivery](#what-a-delivery-starts), and the reason says so. A binding of a kind no observe read serves, such as `comment.changed` or `pr.lifecycle` without `wake`, is reported the same way, so it is never skipped without a word. `workflow wake` prints each as `not observed: binding <id>: <reason>`, and `archon event list` shows why no read serves it. The engine refuses a source's list of a repository no opened-issue binding of it names, or from another time than the engine handed it.

Your forge plugin must support `workitem.opened`. An installed plugin released before it answers `unsupported_op`: each pass reports the failure for the binding, naming the operation and `archon plugin update`, and `archon forge check --data '{"host":"github.com","operations":["workitem.opened"]}'` tests for it before you rely on it.

When you upgrade Archon, restart the observing process (`archon serve` or a `workflow wake --watch` you started by hand; the installed wake job restarts its own): it loads its source plugins' code once. A source named `archon:github` then runs the new version's plugin. A GitHub source plugin named by path needs rebuilding first, as [above](#configure-github-event-starts).

### Write a source plugin

A `module` named by absolute path is an ES module whose default export makes the plugin from `{ sourceInstanceId, config, bindings, observingOnly }`. `config` is the source file's `config`. `bindings` holds each binding file's `{ binding, settings }`, and only the plugin knows what `binding` may hold besides its `bindingId`. The contract is the types and schemas in [`webhook-source-plugin.ts`](https://github.com/coleam00/Archon/blob/main/packages/workflows/src/webhook-source-plugin.ts). The plugin returns:

- `receive(request)`: authenticates a delivery and returns its receipt with the bindings it starts.
- `observe(input)`, when the source can be polled: reads through the forge it is handed and returns what it saw.
- `bindings`: what it says of each binding it was given. This is the only way Archon learns what a binding starts and how, so leave none out. A binding the plugin cannot run is `{ bindingId, refused: [{ path, message }] }`, with `path` naming the field, such as `binding.selector.kind`. Any other is `{ bindingId, event, repo?, workflow, cwd, reads, delivered, unserved?, wake? }`:
  - `reads` lists the reads that serve it: `{ "kind": "label", "repo", "label", "labellers"? }`, `{ "kind": "opened-issues", "repo" }` or `{ "kind": "wait" }` for what the waits it wakes name. The engine hands `observe` only these and refuses any other list. When it is empty, `unserved` says why.
  - `delivered` says whether a delivery starts it by itself.
  - `wake: { workflow, wait, readPastDeadline? }` names the wait it wakes. With `readPastDeadline`, an overdue wait is still read, for an event no delivery carries.

Throw from the factory only when the source itself cannot run, such as a wrong `config` or a missing secret; refuse a binding in `bindings` instead, so the others still run. Under `observingOnly` the host takes no deliveries, so do not require the receiving secret. A plugin that leaves a binding out of `bindings` still runs, and `archon event list` shows that binding as not described.

Export `splitConfig(config)` as well when an earlier version of your plugin read its bindings from inside `config`: it returns `{ config, bindings: [{ binding, settings? }] }`, and [`archon event move`](/upgrading/0-21/) uses it to give each binding its own file.

## Start workflows from any signed webhook

The Standard Webhooks source plugin accepts the published [Standard Webhooks](https://github.com/standard-webhooks/standard-webhooks/blob/main/spec/standard-webhooks.md) `v1` HMAC-SHA256 scheme. It requires `webhook-id`, `webhook-timestamp`, and `webhook-signature`; vendor-specific signatures, `svix-*` aliases, and asymmetric signatures are unsupported. Every authenticated delivery with valid JSON evaluates every configured binding. Configure the sender to send only the events you need.

Archon carries this plugin too: name it as `"module": "archon:standard-webhooks"`, as below.

Set `ORDER_SIGNING_SECRET` in the server environment to your sender's signing secret (`whsec_` followed by base64-encoded key bytes), and `ARCHON_TRIGGER_HOST=orders-host` to execute the bindings below. The files contain only the environment variable's name. A secret that is missing or invalid is reported by name, in the server's log and by attention, and the source takes no deliveries until it is set and the server restarted. Use `https://your-archon-host/webhooks/sources/orders-production` as the sender's URL.

Write the source to a file and add it with `archon event source add orders-source.json`:

```json
{
  "version": 1,
  "sourceInstanceId": "orders-production",
  "module": "archon:standard-webhooks",
  "config": { "version": 1, "signingSecretEnv": "ORDER_SIGNING_SECRET" }
}
```

Then write each binding to a file of its own and add it with `archon event add process-order.json --source orders-production`:

```json
{
  "version": 1,
  "binding": {
    "bindingId": "process-order",
    "hostId": "orders-host",
    "runAsUserId": "2a568f73-e217-40ca-b17d-a784d19fd43a",
    "resource": "orders:processing",
    "overlap": "queue",
    "launch": {
      "cwd": "/srv/archon/orders",
      "workflowName": "process-order",
      "inputs": {},
      "isolation": { "kind": "in-place" }
    },
    "inputMapping": { "order_id": "/order/id" }
  }
}
```

The workflow must declare `order_id` in `inputs:`. `inputMapping` maps input names to [RFC 6901 JSON Pointers](https://www.rfc-editor.org/rfc/rfc6901): `/order/id` selects a nested field, `/items/0` selects the first array item, `~1` escapes `/`, and `~0` escapes `~`. The empty pointer `""` selects the whole JSON document. Mapped values retain their JSON types and override literals in `launch.inputs`. A missing target rejects that binding with a recorded reason; other bindings still run. Preparation rejects undeclared inputs and missing required inputs. Mapped inputs come from the event, so preparation also rejects the binding when the workflow has no `inputs:` declaration.

### Sign a delivery from a shell

This POSIX shell recipe uses OpenSSL and preserves the exact body bytes. Set `ORDER_SIGNING_SECRET` in the sender environment to the same secret as the server, and disable shell tracing when handling secrets. Do not put the secret value in command history.

```bash
body='{"order":{"id":"order-123"}}'
delivery_id='order-123@1'
timestamp=$(date +%s)
key_hex=$(printf '%s' "${ORDER_SIGNING_SECRET#whsec_}" | openssl base64 -d -A | od -An -v -tx1 | tr -d ' \n')
signature=$(printf '%s' "$delivery_id.$timestamp.$body" | openssl dgst -sha256 -mac HMAC -macopt "hexkey:$key_hex" -binary | openssl base64 -A)
unset key_hex
curl --fail-with-body 'https://your-archon-host/webhooks/sources/orders-production' \
  -H 'Content-Type: application/json' \
  -H "webhook-id: $delivery_id" \
  -H "webhook-timestamp: $timestamp" \
  -H "webhook-signature: v1,$signature" \
  --data-binary "$body"
```

`-macopt hexkey:` supplies the decoded key bytes; `-hmac` cannot represent arbitrary binary keys. OpenSSL receives the key in its process arguments, so run this recipe on a trusted sender host. Send fresh timestamps when retrying, but retain the delivery ID and exact body. Timestamps must be within 300 seconds of receipt, in either direction. During key rotation the signature header can contain space-separated `v1,<base64>` entries; any matching entry authenticates the delivery.

`webhook-id` is the durable dedup key within this source instance. A retry of a valid JSON delivery with the same ID and exact body returns 200 and creates no new receipt or start, even if a binding's run-as user has since been removed. Reusing the ID with different body bytes returns 409, even if the JSON values are equivalent. Binding edits do not change an already accepted delivery, except for a binding whose JSON Pointer did not resolve: resending the message with the same ID and body after the mapping is fixed evaluates that binding again and starts it once.

| Status | Meaning |
| --- | --- |
| 200 | Receipt committed, including unmatched deliveries and replays; execution happens afterward |
| 400 | Authenticated body is malformed JSON, and its malformed receipt is retained; or the body is not UTF-8, and nothing is persisted |
| 401 | Missing headers, invalid signature or invalid/stale timestamp; nothing persisted |
| 404 | Unknown source instance |
| 409 | Delivery ID reused with different content; no new receipt or start |
| 413 | Body exceeds 32 MiB (33,554,432 bytes); reading stops before authentication, with no receipt or start |
| 500 | Processing or persistence failed; investigate and retry |

### Security boundary

A valid signature proves possession of the sender's key and integrity of the delivery. It does not make customer text or other event content trustworthy. Mapped inputs reach workflow prompts and scripts as untrusted data; author workflows accordingly. Map only the fields the workflow needs. Resolved inputs are persisted with the receipt's binding, including the whole body if you use `""`, and there is no automatic retention policy. Never map credentials into inputs.

Operator configuration owns the workflow, cwd, isolation, execution host, resource, and run-as user. The body can only supply configured input values, which preparation checks against the workflow's declarations; a workflow that declares no inputs receives none. It cannot choose any launch authority. The plugin reads secrets from the environment and never logs secrets, bodies, or signature headers. The signature covers the exact received bytes, including a leading byte-order mark. Authentication completes before receipt persistence.

## Poll a system that cannot send webhooks

The host scheduler (cron, a systemd timer, launchd, or Task Scheduler) runs an operator-owned poll script. The script lists recent items and reports each with a stable delivery key made from its ID and version, encoded as a base64 JSON pair `[id, version]` in these recipes. Archon deduplicates within the configured source instance and admits the work. It keeps no poll cursor, runs no resident poller, and promises no catch-up. Choose the API's lookback window to cover scheduler downtime; items outside that window are the script's responsibility.

These POSIX shell recipes require `curl` and `jq`. The example API at `$ORDERS_URL` returns a JSON array of objects with string `id` and `version` fields. Each version must identify immutable content. Report a new version when an item changes, and keep the same key and input content across retries.

Save this workflow as `/srv/archon/orders/.archon/workflows/process-order.yaml` and validate it with `archon validate workflows process-order --cwd /srv/archon/orders`:

```yaml
name: process-order
description: Record an order reported by a poll script.
mutates_checkout: false
inputs:
  order_id: { required: true }
nodes:
  - id: record
    bash: printf '%s\n' "$INPUTS_ORDER_ID" > "$ARTIFACTS_DIR/order.txt"
```

Replace the recording node with your order handling. Event values remain untrusted and are persisted with the receipt; pass only the fields the workflow needs.

### CLI-only host

Save `/srv/archon/polled-orders.json` using your own `runAsUserId` from `archon trigger whoami`:

```json
{
  "version": 1,
  "sourceInstanceId": "polled-orders",
  "binding": {
    "bindingId": "process-order",
    "bindingRevision": null,
    "hostId": "orders-host",
    "runAsUserId": "2a568f73-e217-40ca-b17d-a784d19fd43a",
    "resource": "orders:processing",
    "overlap": "queue",
    "launch": {
      "cwd": "/srv/archon/orders",
      "workflowName": "process-order",
      "inputs": {},
      "isolation": { "kind": "in-place" }
    }
  }
}
```

The configuration has no `schedule`, so it is a [fire-only binding](#start-a-binding-only-with-trigger-fire). Schedule the poll script itself; `trigger schedule install` would fire without event values, and refuses a fire-only binding. Set `ARCHON_HOME`, `ORDERS_URL`, and a `PATH` containing the tools your workflows run for the scheduled user, and use absolute executable paths:

```bash
#!/bin/sh
set -eu
poll_dir=$(mktemp -d)
trap 'rm -rf "$poll_dir"' EXIT HUP INT TERM
curl --fail --silent --show-error "$ORDERS_URL" > "$poll_dir/response.json"
jq -c '.[]' "$poll_dir/response.json" > "$poll_dir/items.jsonl"
while IFS= read -r item; do
  delivery_id=$(printf '%s' "$item" | jq -er '[.id, .version] | @base64')
  printf '%s' "$item" | jq -cS '{order_id: .id}' > "$poll_dir/inputs.json"
  /opt/archon/bin/archon trigger fire --binding /srv/archon/polled-orders.json \
    --delivery-id "$delivery_id" --inputs "$poll_dir/inputs.json"
done < "$poll_dir/items.jsonl"
/opt/archon/bin/archon trigger drain --host orders-host
```

The final drain also advances queued work on ticks with no items. Each run's own process admits the next queued start when it ends; the drain covers queued work that waits on something else, as [described above](#choose-a-resource-capacity-and-overlap-policy).

`--inputs` reads a JSON object, including from `/dev/stdin` on Unix, and treats its values as event inputs. `--input <name>=<value>`, repeated per input, sets the same event inputs from the command line, as text; a name given by both flags is refused. Each name must be declared by the workflow under `inputs:` or by its pack as a [setting](/reference/workflow-language/#pack-settings). Event inputs override `launch.inputs` literals; literals still pass through to workflows without `inputs:`. The local operator's access to the Archon installation is the trust boundary, so `fire` needs no signature.

An identical key and inputs reuse the original receipt and still drain the retained receipt's host, even if the binding's run-as user has since been removed. Editing the binding does not start that delivery again. The digest covers `JSON.stringify` of the parsed event inputs, or `{}` when omitted, excluding binding literals. Whitespace differences in the JSON file do not matter; object key order does, so produce stable JSON (the recipe uses `jq -S`), and give `--input` flags in a stable order. Reusing a key with different inputs exits non-zero with a delivery conflict. Without `--delivery-id`, every fire records a new receipt, including when `--inputs` is supplied.

### Server host

Configure the [Standard Webhooks source](#start-workflows-from-any-signed-webhook) above with its `order_id: /order/id` mapping, `ARCHON_TRIGGER_HOST=orders-host`, and the same `process-order` workflow. The poll script can run on a different trusted sender host. Set `ORDERS_URL`, `ORDER_SIGNING_SECRET`, and `ARCHON_WEBHOOK_URL` (for example `https://your-archon-host/webhooks/sources/orders-production`) in that script's environment. It also needs OpenSSL:

```bash
#!/bin/sh
set -eu
poll_dir=$(mktemp -d)
trap 'rm -rf "$poll_dir"' EXIT HUP INT TERM
curl --fail --silent --show-error "$ORDERS_URL" > "$poll_dir/response.json"
jq -c '.[]' "$poll_dir/response.json" > "$poll_dir/items.jsonl"
while IFS= read -r item; do
  delivery_id=$(printf '%s' "$item" | jq -er '[.id, .version] | @base64')
  body=$(printf '%s' "$item" | jq -cS '{order: {id: .id}}')
  timestamp=$(date +%s)
  key_hex=$(printf '%s' "${ORDER_SIGNING_SECRET#whsec_}" | openssl base64 -d -A | od -An -v -tx1 | tr -d ' \n')
  signature=$(printf '%s' "$delivery_id.$timestamp.$body" | openssl dgst -sha256 -mac HMAC -macopt "hexkey:$key_hex" -binary | openssl base64 -A)
  unset key_hex
  curl --fail-with-body --silent --show-error "$ARCHON_WEBHOOK_URL" \
    -H 'Content-Type: application/json' \
    -H "webhook-id: $delivery_id" \
    -H "webhook-timestamp: $timestamp" \
    -H "webhook-signature: v1,$signature" \
    --data-binary "$body"
done < "$poll_dir/items.jsonl"
```

The server drains accepted and queued work. Re-polling sends a fresh timestamp but identical body bytes and delivery ID, so the server returns 200 without another run. A changed body under the same key returns 409. Apply the [signing recipe's security boundary](#sign-a-delivery-from-a-shell), including running OpenSSL on a trusted host with shell tracing disabled.

## Preparation and retained records

The receipt freezes the evaluated bindings and resolved inputs. The execution host later captures the workflow source and resolves the run configuration: on an item, the config the item records, else any `configSource` file, which it then records on the item (see [Items](/reference/cli/#items)). Queue admission freezes that prepared source and configuration; editing live files afterward does not change queued work, except that a run-ended or asks-settled start whose trigger file changed is prepared again ([check bindings after an update](#check-bindings-after-an-update)).

An input mapped from the event, by CLI `--inputs` or `--input`, a Standard Webhooks JSON Pointer, or a GitHub `field` mapping, reaches only a workflow that declares it under `inputs:`, or whose pack declares it as a [setting](/reference/workflow-language/#pack-settings), checked against the setting's type. Preparation rejects a binding that maps event values to a name neither declares. Literal inputs you write into `launch.inputs` or a GitHub `literal` mapping pass through to a workflow without `inputs:`, as they do for a direct run. A workflow that declares `inputs:` rejects any name that neither it nor its pack declares, literal or mapped.

A process that stops during preparation leaves its recorded preparation owner visible; a `trigger fire` that waits a minute on such an owner prints its owner ID. The claim also records the preparing process (host, pid and an instance token). When that process ran on this host and no longer exists, `archon workflow attention` lists the start as `preparation_lost`, with the receipt, binding, workflow, item key and owner ID and the recovery commands; a preparer on another host, or one claimed by an older Archon that records no process, cannot be proven gone and is not listed. After verifying that exact process has stopped, use `archon trigger recover-preparation --receipt <receipt-id> --binding <binding-id> --owner <recorded-owner-id> --yes`, then drain the configured host. Both repairs are operator operations, so an admin reaches them over HTTP (`POST /api/trigger/recover-preparation`, `POST /api/trigger/withdraw`) and chat as well. A failed validation is recorded as rejected and requires a corrected new request.

A start that has not run can be removed with `archon trigger withdraw --request <id>`: a queued one by its request or its receipt, and one nobody has prepared yet, or a refused one that stops no item, by its receipt. Receipt and admission records are retained in the installation store (database or file store). This first version has no automatic trigger-record retention policy. Do not map credentials or unnecessary source content into workflow inputs. A run started by a trigger records its receipt and binding IDs in its `resource_start` metadata; its request ID is the run ID, so `archon trigger inspect <run-id>` shows the request. When a workflow node runs `archon trigger fire`, the receipt records that run and node as its source actor, and `archon trigger inspect <run-id>` and `archon workflow get <run-id>` show them as the requesting run. It grants the started run nothing: it still runs as the binding's `runAsUserId`. CLI-hosted execution writes the ordinary run output to `ARCHON_HOME/logs/trigger-run-<request-id>.log`. Fresh trigger runs have no chat conversation or message history. Inspect their output with `archon workflow get <run-id>` and `archon workflow logs <run-id>`. Previously queued launches that carry a real conversation retain that history destination.
