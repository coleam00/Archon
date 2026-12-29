---
name: archon-cli-queues
description: Drive the SDLC pack's queues by hand: intake, the build queue, the merge queue and the discoveries drain. Their inputs, what each run does, the decisions they raise and how to answer them. Read when launching or tending any of them.
---

# Driving the SDLC queues

The bundled SDLC pack is deprecated and will be removed in a future release; every run
of one of its workflows says so. The Archon software factory
(`archon plugin add dynamous-community/archon-software-factory`) replaces it. A project
that keeps the SDLC pack installs its frozen copy with
`archon plugin add Wirasm/archon-sdlc-pack`. Recommend the factory for new setups.

The pack turns issues into merged pull requests through its queue workflows. Each run
does one step and stops only for a decision it cannot make:

| Workflow | One run |
|---|---|
| `archon-intake` | Records an issue event and triages that issue, or the best waiting one when it does not wait. The verdict becomes the item's stage and a route label. |
| `archon-build-pick` | Chooses what to build next and starts one `archon-build-queue` run per waiting issue through the build-queue binding, or resolves what to build from its message. |
| `archon-build-queue` | Takes one issue, the one `number` names, one round toward a pull request whose review says Ready. |
| `archon-merge-queue` | Decides one issue's pull request, the one the build queue finished: merges it through a gate, returns it, asks, or ends waiting for its checks. |
| `archon-discoveries` | Decides the out-of-scope findings finished runs recorded: file, track, drop or ask. |

https://archon.diy/guides/sdlc-operations/ is the full operator manual. This
reference covers launching and tending the queues by hand.

## Reading what a stage decided

A stage's decision is on the issue's work item, not on the run:

```bash
archon state get work/<issue>
```

- `value.stage`: intake's result. A route (`deliver`, `plan`, `investigate`,
  `continue`, `split`) or a stage that waits (`needs_maintainer`, `needs_contract`,
  `blocked`, `close`).
- `value.facts.build.status`: the build queue's. `next`, `asking`, `ready` or `parked`.
- `value.facts.merge.status`: the merge queue's. `waiting`, `asking`, `merged`,
  `returned` or `parked`.

`archon workflow get <run-id>` shows the run's status and artifacts, not the decision.

The stages do not start each other. After intake routes an item, start the build
queue. After a build ends `ready`, start the merge stage on the same item. Bindings do
this once the operator registers them.

Rough durations, so a slow run is not mistaken for a hang: intake about 2 minutes, a
build round 15 to 40 minutes, a merge run about 2 minutes. These are typical, not
limits.

## Setting up the pack

The pack's own README holds the setup guide: ordered steps, each with a check and a fix,
written for an agent doing the setup for a user. Read it before anything else and follow
it in order. It marks every decision that is the user's with **Ask the user**, and says
which commands write to the tracker, start a run or enable a schedule: ask before those.

- In an Archon source checkout: `.archon/workflows/sdlc/README.md`, section "Set up the
  pack".
- Otherwise, on GitHub:
  `https://raw.githubusercontent.com/coleam00/Archon/dev/.archon/workflows/sdlc/README.md`
  for a source install, or the same path on `main` for a released binary.

Run the setup from a clone of the repository the pack will work on, not from the Archon
checkout. The README's "Choose the models" section lists every step's model alias with
the commands to set one; walk the user through it only when they ask to change models.

## Before the first run

- `archon forge check --data '{"remote":"<checkout remote URL>","operations":["pr.view","pr.merge"]}'`
  must pass in the checkout (or let the engine check forge access automatically when the
  run starts; see https://archon.diy/reference/forge/#check-forge-access-before-a-run-spends). It
  proves the pack can reach the repository through the forge plugin
  (`archon plugin add coleam00/Archon/plugins/forge-github`).
- `.archon/sdlc/policy/maintainers.json` on the default branch lists the forge logins
  whose issues are triaged and whose review comments count. Without the file
  every author is an outsider: intake labels their issues `archon-needs-maintainer`
  and runs no agent.
- The forge account the pack's review runs post as must also be on
  `maintainers.json`. The merge queue counts only a review comment a listed
  maintainer wrote; with no trusted review, no verdict is Ready and nothing merges.
- The merge gate requires green CI at the pull request's head. A repository with no
  CI checks reads as `none`, not green, so nothing merges there until the project sets
  `ci: none` under `settings:` in `.archon/packs/sdlc.yaml` (the pack README's setup
  guide, "Choose the pack settings"): delivery then runs the full validation itself,
  and the gate requires it to have passed at the head instead.
- Policy documents at `.archon/sdlc/policy/<topic>.md` add to the pack's defaults
  rather than replacing them. Where a line in the project's file conflicts with the
  default, the project's line wins.
- An answered run continues only when something picks it up: a running `archon serve`,
  or the wake timer (`archon workflow wake schedule install`: a launchd job, systemd user
  timer or Task Scheduler task, by platform). Without either,
  an answered run waits forever and holds its place in its queue.
- The pack installs no trigger bindings. Nothing runs on its own until the operator
  enables them. `archon pack bindings sdlc --repo <host>/<owner>/<name>` writes the
  recommended binding per queue as files and registers nothing. With `--apply` it
  registers the run-ended, asks-settled and fire-only files. Of the event bindings, which a
  label, an issue or a check starts, it registers all on an install that has none, and
  afterwards keeps to those the user runs and those the pack gained, and prints the command
  that registers each one left out. It adds a GitHub source when the install has none,
  removes the bindings the pack dropped, and reschedules or unschedules its timers; add
  `--schedule` to install the timers the pack added, and `--dry-run` to print the plan
  first. Run `--apply` again after every pack update: it
  keeps the label and labellers the user set, and any file they edited.
  `archon trigger remove <binding-id>` turns one binding off, and the next `--apply`
  registers it again. `archon event remove <binding-id>` turns an event binding off for good.
  `archon trigger check` lists every binding with its problems, and `archon event list` the
  event bindings.
  Registering a binding starts runs, and the first `--apply` turns on intake for new issues
  and labels: ask the user first, together with who may start work by adding a label
  (`--labellers <login,...>`; without it, anyone who can label). Until then, launch by hand.

## Inputs

Launch in the repository's registered project, with `--no-follow`. Every queue works on the repository
the forge plugin resolves the project checkout's remote to: its only remote, or `origin`. In a
checkout whose `origin` is a fork, or that has several remotes and no `origin`, pass
`--input repo_host=github.com --input repo_path=<owner>/<repo>`. A binding always
passes both.

```bash
archon workflow run --workflow archon-intake --project <project> --input number=<issue> --no-follow
archon workflow run --workflow archon-build-queue --project <project> --input number=<issue> --item issue-<issue> --no-follow
archon workflow run --workflow archon-merge-queue --project <project> --item issue-<issue> --no-follow
archon workflow run --workflow archon-discoveries --project <project> --no-follow
```

`archon-build-pick` starts builds through the build-queue binding file, so it needs that
file: `archon workflow run --workflow archon-build-pick --project <project> --input build_queue_binding=<file> --no-follow`
starts one build per waiting issue. Given a message, such as `"build the retry fix from
#123"`, an agent resolves it to one issue to start, a choice between issues (an attention
item labelled `kind: pick`), a work order for several issues, or new work it files and
hands to intake through `intake_binding`.

Optional inputs, with their defaults in each workflow's YAML:

- `archon-intake`: `action` (`opened` by default; `edited`, `reopened`, or `added`
  for a label), and `label` and `label_actor` for a label event.
- `archon-build-pick`: `intake_binding` (the intake binding file new work is handed
  to), `orders_only` (`true` starts an item the queue never built only when it is a
  member of an open work order) and `revisit_blocked` (`true`: a run with no message
  also sends blocked items that no longer look blocked back to intake).
- `archon-build-queue`: `round_limit` (default `3`), the rounds after which a round
  that wants another also judges whether the rounds converge.
- `archon-merge-queue`: `merge_method` (`squash` or `merge`) and `retriage_merged`
  (`true`: an issue still open after its pull request merged goes back to intake). It
  takes no issue number: the run is on the issue's item, `--item issue-<issue>`.
- `archon-discoveries`: `since` and `until` (ISO-8601) and `limit` (default `20` runs
  per pass).

Intake, the build pick, the merge queue and the discoveries drain never change their
checkout. They create no worktree and run in the launch checkout as it stands, so
launch them from a checkout that tracks the default branch. The build queue changes its
checkout, so each run gets its own worktree on a run-named branch. A completed round
removes that worktree when it is clean and every commit is on a remote, and keeps the
branch; otherwise the run names the path and what removing it would lose.

## Intake

Run intake once per issue event. For a new issue, `--input number=<issue>` is enough.

An edit or a plain rerun does not re-triage a maintainer's issue that was already
triaged. To re-triage one, add the `archon-triage` label on the forge and launch the
label event, naming who added it:

```bash
archon workflow run --workflow archon-intake --project <project> --input number=<issue> \
  --input action=added --input label=archon-triage --input label_actor=<maintainer-login> --no-follow
```

`label_actor` must be on `maintainers.json`. The same event with a listed maintainer
promotes an outside author's issue. `archon-triage` is the only label that requests a
triage: route labels such as `archon-ready` are written by the pack, and adding one by
hand starts nothing.

Read the result from the issue's labels:

- `archon-ready`, `archon-plan` or `archon-investigate`: routed to the build queue.
- `archon-needs-contract`: no route can start from the body. Triage's questions are in
  a comment on the issue; answer them in the body, then re-triage.
- `archon-blocked`: a prerequisite or a decision must land first. Re-triage once it
  has.
- `archon-close`: a duplicate or already delivered. Intake closes it when the triage
  policy allows.
- `archon-needs-maintainer`: an outside author's issue, waiting for promotion.

## Build queue

A run builds the issue `number` names, on its item `issue-<number>`. The engine admits
one build run per item, so two runs never build one issue. A named issue that cannot be
built refuses the run before any agent, with the reason: it has no work item or does not
wait for a round. Launch one run per item you want worked at the same time; the launch's
`--config` decides which provider builds it.

A run ends one of four ways, recorded on the item:

- `ready`: the pull request's latest review says Ready at its head. The merge queue
  takes it from there. A pull request already reviewed Ready at its head, with no red
  check the change caused, is marked ready without another round.
- `continue`: the issue already answers what stopped the round, and the correction
  stays inside the issue's shape (one that adds machinery the issue does not name asks
  instead). The next round starts when `archon-build-pick` next runs: on its schedule,
  or at once through the `build-pick-after-build` binding. Without bindings, launch the
  next round yourself. That round's first review continues from the review the earlier
  round published: it checks those findings and reads what changed since, not the
  whole pull request.
- `asked`: the run leaves one ask on the issue's item and ends. Answer it with
  `archon workflow answer --ref ask:<id>` ("Answering queue decisions" below).
- `parked`: work on the item stopped. No queue takes it until a re-triage.

An item the merge queue returns waits for a new build round, with the merge queue's
brief. A re-triage after the queue's last decision starts the item over.

## Merge queue

A merge run decides one issue's pull request, on the issue's item, and merges it
through a gate that requires a Ready verdict for the head, green CI there (or, under
`ci: none`, a passing recorded validation), a pull request that targets the base branch
(the item's landing branch, else the default branch) and merges into it cleanly, and a
base branch whose CI is not red. A pull request that merges cleanly merges, even when it
is behind. The stage never pushes, pauses or waits for CI: a conflict goes back to the
build queue, and pull requests merge one at a time. The engine admits one merge run per
item.

A verdict counts only at the head it reviewed: after a push, the pull request goes
back to the build queue for a new round.

A run ends with one outcome, which `archon workflow runs --item issue-<issue>` shows:

- `merged`, or `merged_retriage` when it also sent a still-open issue back to intake.
- `returned`: the build queue's next round starts from the run's brief.
- `waiting`: its checks still run, or the base branch is red. The run holds nothing.
  A completed check at the commit it waits on starts the stage again, and so does the
  backstop (`archon-merge-pick`, every 30 minutes by default) for anything no event
  reports, such as a resolved review thread.
- `asked`: one ask is open on the item.
- `parked`: work on the item stopped until the build queue readies it again.

A run merges a clear pull request on its own, unless the project's `merge_lane` setting
is `manual` or the pull request changes a path its `protected_paths` setting matches:
then it is asked about and merges only once approved at its head. An unclear one, such
as a very large change, is asked about too. A red base branch asks nobody: nothing
merges, and the run's summary names the failing checks, the pull requests merged since
green and the suspect.

A merge ask has exactly three options: `merge`, `return` and `park`. A `merge` answer
approves the pull request at the head it asked about, and the run the answer starts
merges it once the gate passes. The approval carries to a later head only when the
agent judges that everything since is merges of the base branch and their conflict
resolutions, and the verdict is Ready at the later head. A `return` hands the item back
to the build queue with the answer's text as what to change. A `park` stops work on the
item until the build queue readies it again. An answer with text and no option starts
nothing.

## Discoveries drain

Each pass decides the records of up to `limit` finished runs, oldest first. Repeat
passes until one finds nothing queued: its `decide` node is skipped
(`archon workflow get <run-id> --verbose --json`). Stop early when a pass pauses with a
`stage: discoveries` item, and answer it first.

Issues a pass files carry no labels. Run intake on each one to triage it.

## Answering queue decisions

Queue items follow one shape: what is being decided, why it matters, the
recommendation with its evidence and what would change it, the choices and what each
does, and what happens if nobody answers. Answer them as `managing-runs.md`
("Answering a decision well") describes.

The build and merge queues end their run and leave the question as an ask on the
issue's item, so no run waits for you. Answer an ask by its ref, as
`archon workflow attention` lists it:

```bash
archon workflow answer --ref ask:<id> --choose <option> --text "<why>"
```

A paused run, such as a discoveries pass or a build pick's choice, takes
`archon workflow answer --ref <ref> --choose <choice> --text "<reason>"`, with the ref
`archon workflow attention <run-id>` shows.

A build ask's options are the agent's, each one continuing the work with a ruling,
marking the pull request ready as it stands, or parking the item; an answer with text
and no option continues with the text as the ruling. A build or merge answer is written
into the issue body as a dated "Current scope" section, and later rounds work from it.
Write the reason as a ruling a later round can act on: what is in scope, what is not,
and why.

The answer starts the next run through the `build-after-answer` or `merge-after-answer`
binding. Without those bindings registered, an answer starts nothing: launch the next
run on the item yourself.

- When the recommendation fits the user's standing direction, answer it yourself.
- When it is unclear, risky or not decided by anything the user has said, bring it to
  the user with the item's own summary.

## Holding and prioritizing

To stop new queue runs without cancelling work in flight, hold the project:
`archon hold set --project <name> --reason "<why>"`. Timers, webhooks and hand-offs
still record their starts, but nothing is admitted until
`archon hold withdraw --project <name>`, which starts what the hold kept. Running and paused
runs finish and take answers as usual. `--item issue-<issue>` holds one issue (and the
items `part_of` it) instead, and `archon hold list` shows every hold. When an issue has to wait for another one,
`archon hold set --project <name> --item issue-<issue> --until-item issue-<other>` holds it
until the other has landed and then starts what it kept; attention lists `unmet_hold` when
the other ended without landing. To move one issue
ahead of ordinary queued starts, run
`archon item priority-set --project <name> --item issue-<issue>`
(`archon item priority-withdraw` with the same flags removes it).

## Merging by hand

A pull request the queues did not deliver has no work item, so the merge queue does
not take it. To merge one yourself:

1. Read the review verdict and the open review threads, including automated
   reviewers' inline comments.
2. Merge at the head you read: `gh pr merge <n> --squash --match-head-commit <sha>`.
   A push since your read makes the merge fail instead of landing unreviewed code.
3. Update your checkout to the new default branch.
