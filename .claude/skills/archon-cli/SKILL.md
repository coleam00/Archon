---
name: archon-cli
description: |
  Drive Archon through its CLI: run AI workflows on a repo, watch and answer the runs
  that need a decision, drive the bundled SDLC reference pack (triage to land), set up, update or configure Archon, and author and validate workflows.
  Use when the user says "use archon", "run archon", "archon workflow", "fix issue #N
  with archon", "have archon review this PR", "what's running / check run <id>",
  "answer/cancel/resume that run", "triage this issue with the
  reference pack", "set up archon", "update archon", "configure archon", "change my archon config",
  "create a workflow", "author a workflow", or asks how to write a better Archon prompt.
  NOT for: doing the coding work yourself. Archon delegates it to isolated runs.
argument-hint: "[workflow | run-id | intent]"
---

# Archon CLI

Archon runs multi-step AI workflows through the `archon` CLI. Git projects run in
isolated worktrees by default; registered folder projects run in place. You sit on
top of the runs: you write the brief, launch, watch one stream, answer the decisions
that reach you, and read what each run left behind.

Route by intent:

| The user wants to... | Read |
|---|---|
| Run a workflow on real work | `operate/running.md` |
| Inspect, answer, cancel, resume or restart runs | `operate/managing-runs.md` |
| Set up or run the software factory (the recommended factory pack, `dynamous-community/archon-software-factory`) | its README's setup guide (https://github.com/dynamous-community/archon-software-factory), then the pack's own skill (`setup/setup-and-config.md`, "Install the skills") |
| Set up or drive the bundled SDLC reference pack | `operate/queues.md` |
| Find out why a run failed or hangs | `operate/troubleshooting.md` |
| Set up Archon or change config | `setup/setup-and-config.md` |
| Update Archon to a new release | `setup/setup-and-config.md`, "Update Archon" |
| Author or change a workflow | `authoring/authoring-workflows.md` (then `node-reference.md` and `variables.md` in the same folder) |
| Know something about Archon these files do not cover | `archon docs`: this version's documentation and example packs, offline |
| Improve a node prompt or a run message | `authoring/prompting-mistakes.md` |

- When the intent is clear ("build me a workflow for X", "triage issue #42 with
  the reference pack"), go straight to the reference. Do not ask.
- When it is ambiguous, ask which of these the user wants.
- On a machine where `archon doctor` fails, start with `setup/setup-and-config.md`.

## The operating loop

1. **Discover.** `archon workflow list --json` gives compact descriptions. For each
   plausible candidate, read the full description with `archon workflow list <name>
   --full`. Choose from full descriptions, never from names you remember.
2. **Check the brief.** The message, issue body or document the run reads is the
   contract the run is measured against. It must state the problem, why it is worth
   solving, why now, the desired outcome, the invariants and the acceptance. If any
   is missing, say which, propose wording, and get the user's agreement before
   launching. `operate/running.md` has the full check.
3. **Launch without following.** Name the workflow and the project, and pass the work
   as a message, the workflow's declared inputs with `--input`, or both. When
   `archon workflow list` shows `Message (required)` or `Message (optional)`, the message
   fills one of those inputs: give the message or that input, not both. `--no-follow`
   returns once the start is admitted or queued, with the run's id:

   ```bash
   archon workflow run --workflow <workflow> --project <project> --branch <branch-name> --message "<the work>" --no-follow
   archon workflow run --workflow <workflow> --project <project> --input <name>=<value> --input <name>=<value> --no-follow
   ```

4. **Watch once.** Run one stream as a background task of your harness, however many
   runs you launched:

   ```bash
   archon workflow attention --watch --json        # this project; add --all for the install
   ```

   Act on each line's `needs` field, not its `type`: `answer` means a decision waits
   for you; `look` means something went wrong that no question describes (a run
   failed or lost its owner, hit a usage limit, stopped, was refused at start, or the
   stream itself degraded or errored), so read the run; `nothing` means no action,
   and a `resolved` line with it tells you an ask you were shown has closed, so stop
   working on it. A run that completes otherwise writes no line unless you add
   `--notices`, which also writes the `needs: "nothing"` lines for runs that completed,
   were cancelled or resumed, and the notices runs emit. Or check `archon workflow runs
   --json`, or block on one run with `archon workflow wait <run-id> --json`. Act on the line, then keep reading.
5. **Answer deliberately.** Read the item's question, its recommendation and the
   evidence it links. Answer it by its ref, with a reason:
   `archon workflow answer --ref <ref> --choose <decision> --text "<reason>" --json`.
   The answer is recorded; a running `archon serve` or `archon workflow wake`
   continues the run, or the result names the `resume` command to run.
   Add `--as <name>` on an attention wait so the record says which agent answered.
   `operate/managing-runs.md` covers every form.
6. **Read the result.** A completed run is not a verdict. `archon workflow get
   <run-id> --json` gives the normalized `outcome` and `leave_behind.artifactFiles`.
   Read the report before telling the user what the run concluded.

## Hard rules

- **Never launch on a thin brief.** A weak input does not produce a weak result. It
  produces a confident, well-formed answer to the wrong question, at full price.
- **Launch with `--no-follow`.** Every run executes in its own background process,
  never in your shell. Without `--no-follow` (or `--json`), `workflow run` follows the
  run's output to its end and exits 0 when it completed, its own `cancel:` node ended
  it (last line `Ended by the workflow at node '<id>': <reason>`), or it waits for an
  operator; 1 when it failed or was cancelled any other way; and 2 when the start was
  refused. Ctrl-C stops
  following, leaves the run or queued start as it is, and prints how to end it. With
  `--no-follow`, follow it later with
  `archon workflow logs <run-id> --follow` or `archon workflow wait <run-id>`;
  `resume` returns the same way, once a background process has claimed the run. A
  start needs a CLI identity: `ARCHON_USER_ID`, or `USER`.
- **Never put a shell `timeout` on a run.** A full pipeline outlasts any wrapper you would pick, and the wrapper kills it mid-node. The wrapper kills the follower, not the run, and the task's exit status is then the wrapper's, not the run's. Launch with `--no-follow`, or follow as a background task with no timeout, and read `archon workflow get <run-id>` for the real status. A `failed` or `paused` run is resumable: `archon workflow resume --run <run-id>` skips completed nodes, so resume it instead of relaunching. A killed run can still show `running`; `archon workflow resume --run <run-id>` continues it too. Resume checks for a live owner first: if one still answers it refuses as `live_owner` and names its host and pid, and if the recorded owner is on another host or user it refuses as `owner_unreachable` because it cannot ask. A refusal exits `2`; under `--json` its `refusal.final` says whether resuming again can work without something else changing the run first. On `live_owner`, resume again once that process no longer answers at the run the refusal names, unless the run you are resuming has completed or been cancelled by then. The process need not exit: a server stops answering for a run when its execution of the run ends, and keeps running. If the owner is stuck, check what that process is before you stop it and resume: a server may host other runs, and stopping it interrupts them too. Do not `archon workflow cancel` the run first: cancel ends the run as `cancelled`, and resume refuses a cancelled run. Resume never picks between runs for you: give the full id with `--run` (find it with `archon workflow runs --json`), or `--project <project> --item <key>` for an item's one failed or paused run.
- **One watcher, not one per run.** One `workflow attention --watch` stream covers
  every run in scope, including runs that triggers or other sessions start. A
  `workflow wait <run-id>` per run is fine for one or two runs; with dozens it
  contends for the database.
- **Stop work only when you mean to end it.** `archon workflow cancel` stops the run
  mid-node, and that node's provider session and unsaved work are lost. Let a run reach
  its next pause or end when you only want to stop launching more. When one turn is
  stuck on a tool or background command that never finishes, `archon workflow
  end-turn --run <run-id>` ends that turn and keeps the run (`operate/managing-runs.md`,
  "A stalled turn").
- **Merge only what was reviewed.** When you merge a pull request by hand, pin the
  merge to the reviewed head (`gh pr merge <n> --match-head-commit <sha>`), read the
  open review threads first, and sync your checkout afterwards.
- **Author agent-first.** In a workflow you write, an agent node with typed output
  judges, scripts read facts and act at boundaries, and YAML only wires them.
  `authoring/authoring-workflows.md` ("Agent-first") has the rule and an example.

## Gotchas

- The current directory selects the project for discovery and project listings;
  `workflow run` takes its project from `--project`. `workflow status`, `workflow runs` and `workflow attention` default to
  that project; add `--all` for the whole install. For a git project, run from the
  repo root. Register a non-git folder with `archon project add --path <dir> --folder`. A full run ID
  works from any directory.
- Attention items are more than paused runs. A run waiting for an answer is an
  item with `needs: "answer"`; a failed, stopped or ownerless run, a stalled turn, a
  usage limit or a refused start is an item with `needs: "look"`. Only the first kind
  takes `answer --ref`.
- `workflow status` and `workflow runs` set `scopeFallback: true` in JSON when an
  unregistered project produced an install-wide result.
- Prefer `--json` whenever you will parse output. Only a command whose usage shows
  `[--json]` takes it; any other refuses it and does nothing.
- `archon --help` is authoritative. If a flag this skill names is rejected, trust the
  CLI's help and tell the user about the drift.
