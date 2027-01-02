---
title: Call archon from a script
description: Read this when you call archon from a script, a CI job or an agent and need its exit codes, JSON, names or ids, or must wait for a run. For one command, use its --help.
category: reference
area: cli
audience: [user, operator]
status: current
sidebar:
  order: 4
---

This page has the rules that hold for every `archon` command. What one command does, its flags, its exit codes, what it deletes and every way it can refuse are in its own help:

```bash
archon workflow cancel --help   # one command
archon item --help              # a group of commands
```

Do not print `archon --help` into an agent's context: it lists every command in thousands of words. Find the group here, then ask for its help.

| To | Group |
|---|---|
| Start, watch, answer and stop runs, or test a workflow | `workflow` |
| Register and change projects | `project` |
| See where a piece of work stands, end it, or change what it depends on or lands on | `item`, `link`, `landing`, `ruling` |
| Find out why work did not start, hold it back, or change how much runs at once | `trigger`, `event`, `hold`, `capacity` |
| Install packs and plugins, and register a pack's rules | `plugin`, `pack` |
| Choose agents, models and accounts | `provider`, `ai`, `credential` |
| Check, update, back up and clean up the install | `doctor`, `update`, `home`, `isolation` |
| Keep small data between runs | `state` |
| Read the documentation of the installed version | `docs` |

## Read the result

Add `--json` when a program reads the output. `--help` shows which commands take it. Any other command refuses it and does nothing. Most print one JSON document. Streams print one document per line: `workflow attention --watch`, `workflow wake --watch`, and `workflow logs`, which is JSON lines without the flag.

The exit code says what happened:

| Exit | `--json` prints on stdout | What to do |
|---|---|---|
| 0 | The result | Go on |
| 1 | `{ "ok": false, "error": "..." }` | The command was used wrongly, or Archon failed. Fix the command, or run `archon doctor`. The text is for reading, not for parsing |
| 2 | `{ "ok": false, "refusal": { "code": "...", "message": "..." } }` | The command was well formed, and Archon refused: what you named is not there or not unique, its state does not allow it, or you may not do it. Branch on `code`, never on `message` |

- This holds for every command, with two exceptions: [`state`](/reference/state/) and [`forge`](/reference/forge/) print answers of their own when a call does not work, and give 2 a meaning of their own.
- `--help` lists each `code` with its meaning. Some refusals carry more fields, such as `candidates` when a project's name is not unique. Some commands also print fields beside `refusal`, such as the `runId` you passed.
- The exit code is the same without `--json`, except for `workflow run`: with `--json`, as with `--no-follow`, it exits 0 once the start is recorded, whatever the run does later. `archon workflow wait <run-id>` gives the run's result.
- A word or a flag that the command does not read is refused before the command does anything, with exit 1. This holds for `state` and `forge` too.
- A check that finds problems, such as `validate`, `doctor` or `workflow test`, also exits 1. It prints its report and no `error`.
- `archon doctor` also checks the folder you are in. `archon home doctor` is what a remote agent reads with `installHealth`: it marks the checks of a folder `not_checked`.
- A command can have more exit codes, such as 3 when a `--timeout` passed. The **Exit codes** part of `--help` lists them. Without that part, there are only 0 and 1.
- Test the exit code, not `ok`: some reads, such as `workflow runs --item`, print the data without it.
- The reason a run failed is for reading, not parsing. Over 600 characters it keeps its start and its end, and says how many characters are left out and that `archon workflow get <run-id>` prints all of it.
- Keep stderr apart. Without `--json`, errors and warnings go there, one plain line each. A command writes log records there only with `--verbose` or `LOG_LEVEL`; a watch always does, and `workflow signal` and `workflow wake` do while they execute a run themselves. `workflow wait --json` also writes what it waits for to stderr. `archon serve` is the exception: its log is on stdout.
- **Exit 0 of a run is not a verdict.** A run that completed with the outcome `failed`, and a run that paused to ask something, both exit 0.

**One refusal means "not yet": `start_not_prepared`.** The start is recorded, so do not start it again. `retry` in the refusal says who tries it again and the command that does. With `retry.notBefore`, nothing does before that time.

**A start can take minutes to begin.** When its [preparation fails](/guides/starts/#a-start-whose-preparation-failed) without a known reason, `workflow run`, `workflow restart`, `item order`, `start retry` and `trigger fire` wait and prepare it again, also with `--json` or `--no-follow`. That takes a little over four minutes at most, plus the preparations, and stderr says so. Stopping the command does not lose the start.

If a call that starts work was cut off, look before you repeat it: `archon workflow runs --all --json`. A second `workflow run` is a second run, and it is paid for again.

## Name a project, run, item or ask

- **Project:** its id, name or key, as `archon project list` prints them. Upper and lower case matter. The id never changes. The key is set when the project is registered and stays the same after a rename. A name or key that matches several projects is refused with their ids.
- **Run:** its full id, which `archon workflow runs` prints. Commands that change a run accept nothing shorter. `workflow get`, `logs`, `artifacts` and `wait` also take a short id, the start of the full one, but only in the run's project. `workflow get` lists every sub-run the run started, finished or not. Get a sub-run by its id to see the ones it started. `workflow runs` prints a page, 20 runs or `--limit` up to 500. With `--json`, while `next` is not null, pass it as `--after` for the following page. `workflow status` lists only the newest 50 running and paused runs. With `--json`, `total` counts them all. While `next` is not null, the rest is `archon workflow runs --status running --status paused --after <next> --json`, with the same project or `--all`.
- **Item:** its key together with its project, such as `--project my-app --item issue-42`. Most commands that act on a run take this in place of `--run`. When several runs match, they refuse and list them.
- **Ask, or any other entry of attention:** its `ref`, copied whole from `archon workflow attention`. It names one question at one moment, so an answer that comes too late is refused and changes nothing. `archon workflow attention --all --json | jq '.items[] | select(.kind == "ask")'` lists the questions that wait for an answer.

## Say which project you mean

Most commands that show `--data-file` in their help never look at the folder they run in. They act on what you name.

These commands read the project of the folder you are in:

- `workflow list`, `runs`, `items`, `status`, `attention`, `dry-run` and `test`, and `workflow wait --item`
- `validate` and `state`

In a script, do not depend on the folder:

- `--cwd <checkout>` works on all of them. A relative path in a flag or an argument is read from `--cwd`, or from your current directory when you leave it out. Only `--stubs` and `--stubs-init` of `workflow dry-run` differ: they are read from the checkout root.
- `--all` reads the whole install, on `workflow runs`, `status`, `attention` and `limit-waits`.
- `--project` works on `workflow runs`, `workflow attention`, `workflow limit-waits`, `validate workflows` and `state`.

**In a folder that is not a registered project, `state` does not fail.** In a Git checkout it registers the repository first. In any other folder it reads and writes documents that belong to that folder alone, so `state list` there is empty until you put one. `workflow attention` there shows the whole install and says so. With `--json` it sets `scopeFallback: true` when it falls back this way, and `false` with `--all`. `workflow runs` and `workflow status` list the whole install too, and `--json` says so with `project: null`. Without `--json`, `workflow status` does this only in a git repository; in any other folder it fails. These have no `scopeFallback`: `workflow attention --watch`, which writes a note to stderr instead, and `workflow attention <run-id>`. `workflow attention --wait`, `workflow runs --since` and `workflow limit-waits` do not fall back: in such a folder they refuse unless you pass `--all` or `--project`.

`workflow run` always needs `--project`. It uses that project's registered checkout, not your folder.

## Pass long or quoted text

Every command that shows `--data-file` takes its whole input as JSON in place of flags. Nothing then needs shell quoting:

```bash
archon workflow answer --json --data-file - <<'JSON'
{ "ref": "<ref>", "choose": ["approve"], "text": "It's fine: \"legacy\" stays." }
JSON
```

The keys are the flags in camel case: `--no-worktree` is `noWorktree`. A flag you can repeat is a list, or an object for `name=value` pairs, such as `"inputs": { "issue": "42" }`. `--help` names the few that differ. Do not mix input flags and `--data-file` in one call; `--json` and `--as` may stand beside it.

For a long workflow input, use `--input-file <name>=<path>`. Never pass a secret as an argument or an input: other processes and the run's record show it.

## Start a run and wait for it

This job fails when the run fails, when its own verdict is negative, or when it stops to ask something. `check` stands for a workflow of your own:

```bash
set -euo pipefail

start=$(archon workflow run --workflow check --project my-app --no-worktree --json) \
  || { echo "$start"; exit 1; }
id=$(jq -r .runId <<<"$start")
archon workflow wait "$id"
archon workflow get "$id" --json | jq -e '.status == "completed" and .outcome != "failed"'
```

- **In CI, keep `--no-worktree`.** The run then works on the commit that is checked out, also in a shallow clone. Without it, a run gets a new worktree cut from the base branch. It checks that code and not yours, and can pass. In a shallow clone it is refused.
- With `--json`, or with `--no-follow`, `workflow run` returns once the start is admitted or queued. The run goes on in a process of its own, on this machine. Workflow keys that Archon ignores are named on stderr, so stdout stays one JSON document.
- Under a [hold](/guides/starts/#hold-new-work) the start waits, `runId` is null, and `wait` fails.
- `workflow wait` returns when the run ends or needs someone, and says what it needs as `workflow get` does. Without `--timeout <seconds>` it waits as long as that takes. If your shell gives up first, call it again. The run does not notice.
- `outcome` is `succeeded`, `failed`, the name when the workflow ends in one of several named outcomes, or null when it declares no verdict.
- To wait for many runs, use one stream in place of many waits: `archon workflow attention --watch --all`. [Watch runs](/getting-started/operate/#stream-the-queue) explains its lines, and [the attention stream](/reference/attention-stream/) is the contract for a program that must not miss one.
- A CI machine that is new each time first needs the project: `archon project add --path . --name my-app`. If the workflow has an agent node, it also needs that agent with a login, and its provider. The machine must live until the run ends.

## Say who acts

The CLI acts as the operator of the install and may do everything. Its name in the records is `ARCHON_USER_ID`, or else `$USER`. A container or CI job often has neither, and then no run starts: set `ARCHON_USER_ID`.

`--as <name>` puts another name on one answer, ruling or end, so that the record shows who decided. Use it when an install has more than one operator. Archon records the name as you say it and checks nothing, so it grants no rights.

A script's environment is not a terminal's: see [environment](/reference/environment/) for which file wins and why an exported variable can be missing.
