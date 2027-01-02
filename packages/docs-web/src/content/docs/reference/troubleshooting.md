---
title: Troubleshooting
description: Read this when a login, provider, checkout or project is broken and the error message did not settle it.
category: reference
area: cli
audience: [user, operator]
status: current
sidebar:
  order: 17
---

Start with these two commands. Most errors name their own fix, so this page has only what an error cannot tell you.

```bash
archon doctor                  # logins, providers, database, holds, forge, projects
archon workflow get <run-id>   # why one run failed
```

`archon doctor --json` gives a program every check with its state. Run `doctor` as the same user, and with the same environment, as the process that has the problem. A server started by the system often has another `PATH` and other variables than your terminal.

For a run that waits, failed or hangs, see [stop, resume or restart](/guides/stop-and-resume/). For work that did not start, see [starts](/guides/starts/). The two most common cases:

- **I answered and nothing happens.** No waker runs, so nothing continues the paused run. Run `archon workflow resume --run <run-id>`, and [start a waker](/guides/starts/#who-starts-the-work).
- **I added the label and nothing starts.** `archon event list` shows whether a watcher runs, when it last read the label, and whose labels count.

## A setting or key has no effect

- **A variable:** another file may set it, or your app's `.env` names it, which removes it. See [environment](/reference/environment/#a-variable-has-no-effect).
- **A key in `config.yaml`:** see [configuration](/reference/configuration/#a-setting-has-no-effect-or-the-file-is-refused).
- **Either one, on a server:** restart `archon serve` after a change.

**A field in a workflow file** can have no effect too. Archon drops a field it does not know, or a wrong value in an optional one, with a warning, and runs without it. `archon validate workflows <name>` shows the warnings.

## Claude or Codex is not found

The installed Archon does not contain Claude Code or Codex. Install them, then run `archon doctor`. If one is installed and still not found, Archon was started with another `PATH`. Name the file in `~/.archon/config.yaml`:

```yaml
assistants:
  claude:
    claudeBinaryPath: /absolute/path/to/claude
  codex:
    codexBinaryPath: /absolute/path/to/codex
```

`CLAUDE_BIN_PATH` and `CODEX_BIN_PATH` do the same. A wrong path there is an error. Archon does not go on searching.

On Windows, Archon does not start the `codex.cmd` that npm installs. Install Codex with [OpenAI's installer](/getting-started/agents/#codex).

**The provider plugin has the wrong version.** Each provider is a plugin that must match Archon's version. After you update Archon by any other way than `archon update`, add them again: `archon provider add claude codex`.

## Claude uses the wrong account

Run the workflow with `--verbose`, or look in the server's log, for `provider.plugin.log` with `credentialInput`:

| Value | Meaning |
|---|---|
| `delivered` | Archon gave Claude the credential stored for this project or install |
| `forwarded` | Archon passed on keys from its environment. `credentialKeys` names them |
| `none` | Archon gave none. Claude uses its own login |

For `forwarded`, a key in an `.env` file wins over the login you expect. Remove it. To choose an account per project, see [credentials](/getting-started/credentials/).

## Codex says it has no usable login

Run `codex login` as the user that runs the server, then `archon doctor`. The line must say `codex: usable`. If it says that Codex uses the credential connected in Archon, then doctor did not test the login itself.

When several Codex processes refresh one login at the same moment, one of them can hold a rejected token for a while. Archon reads the login again before it refuses, so an error that stays is real.

Codex does not work in container runs. Leave out `--container`, or use Claude.

## A Claude node waits and then fails before the first output

A slow machine or model can need longer than the 60 seconds that Archon gives Claude to begin. Raise the limit in `~/.archon/.env`:

```bash
ARCHON_CLAUDE_FIRST_EVENT_TIMEOUT_MS=120000
```

## A clone or a GitHub call fails

```bash
archon forge check --data '{"remote":"https://github.com/<owner>/<name>","operations":["pr.view"]}'
```

This makes one real read with your token or `gh` login, and says why it fails. One is enough: a `gh auth login`, or one of `GH_TOKEN` and `GITHUB_TOKEN`. See [forge](/reference/forge/).

**With a GitHub App, this command does not test the App, and you need no login.** Set neither variable: the server refuses to start with one. Do not log in to `gh` just to make the command pass: event sources and the item tracker would then use that login in place of the App. `archon event list` shows why a source failed, and [the App page](/adapters/github-app-setup/#something-is-refused) says what to do.

## Why did a node do that?

Read the transcript. It has one JSON object per line, with a `type`:

| `type` | Holds |
|---|---|
| `node_start`, `node_complete`, `node_error`, `node_skipped` | The life of a node, named in `step` |
| `assistant` | What the agent said, in `content` |
| `tool` | A tool call: `tool_name` and `tool_input` |
| `exec_output` | What a shell or script node printed, and its `exit_code` |
| `workflow_resume` | The run was resumed here |

```bash
# the last thing the agent said
archon workflow logs <run-id> | jq -sr 'map(select(.type == "assistant") | .content) | last // empty'

# every error
archon workflow logs <run-id> | jq 'select(.type == "node_error" or .type == "workflow_error")'

# what one shell or script node printed
archon workflow logs <run-id> | jq 'select(.type == "exec_output" and .step == "<node-id>")'
```

A skipped node says why:

| Reason | Meaning |
|---|---|
| `when_condition` | Its `when:` was false |
| `when_condition_parse_error` | Its `when:` cannot be read, so the node was not run. Fix the expression |
| `trigger_rule` | A node before it was skipped or failed. After a branch, set `trigger_rule` on the node that joins |
| `prior_success` | It completed before the run was resumed |

[Order and conditions](/guides/order-and-conditions/) explains the rules.

## The checkout or the project

### Two clones of one repository

Archon has one project per remote. A second clone is refused with "already registered". Use the registered clone and `--branch` for work side by side. `archon project list` shows where it is.

An install from an older version can hold both. `archon project list` and the console then name the project that stands for the remote, the oldest, beside the other one.

### The checkout was moved or deleted

```bash
archon project move --project <id|name|key> --path <new-absolute-path>
```

The project keeps its runs, items and state. The move also reconnects the project's worktrees to the new folder, and changes no file in them. The result names them in `reconnectedWorktrees`. If the project already has the new path but its worktrees are still broken, as after a move with an older version, run the same command again.

`unlinkedWorktrees` names each worktree that was not reconnected, with the reason and what to do. A worktree that still works with another checkout, such as the original after you moved the project to a copy, is left alone. It also names a worktree whose own folder is not at the path Archon has for it, for example because it moved with the project. Put the folder back at that path, which `archon isolation list` shows, then repeat `archon project move` with the project's current path.

If the disk is only not mounted, mount it and try again. Point a project at a main checkout, not at a worktree that you will delete.

The command also records a Git remote that [lost its SSH port](/reference/forge/#an-ssh-remote-with-a-port). Any other change of remote is not recorded.

A chat whose folder is gone refuses each message. Send `/setproject <name>` to continue in the project's checkout.

### A worktree directory was deleted by hand

Git still lists the worktree, so a new run on that branch is refused. If the directory is on a disk that is not mounted, mount it and run again. If it is gone for good, clear its entry, then start the same run again:

```bash
git -C <repository> worktree remove <path>
```

This keeps the branch and its commits. Uncommitted files went with the directory. `archon isolation complete --branch <name>` also clears the entry while Archon still has a record of the worktree, but it deletes the local branch too.

If the entry is locked, Git refuses that command. `git -C <repository> worktree list --porcelain` shows the lock and its reason. Find out who holds it: another start may be creating the worktree. Only when nothing uses it, run `git -C <repository> worktree unlock <path>`, then the command above.

### Runs start from an old base branch

The project may have a stored base branch. Remove it to follow the default branch of the remote, in the console under **Base branch** in the project's menu, or with:

```bash
archon project set --project <id|name|key> --clear-base-branch
```

`worktree.baseBranch` in the project's `.archon/config.yaml` still wins over both.

### A worktree belongs to a different clone

An older registration or a manual change can leave a worktree of another clone at the path Archon wants. Look at `git worktree list` in both clones. Save what is in it, and remove it from the clone that owns it. Archon does not take it over.

### Git cannot read objects that are there

Git says `Could not read <id>`, `unable to read tree` or `unable to read sha1 file`, in a refused start, a worktree that cannot be created, or a command in a run. Archon adds the cause when it finds it: git's pack table (`multi-pack-index`) names packs that are gone. Git 2.56 and newer read past such a table. Delete the table in the clone, then start again:

```bash
rm -f "$(git rev-parse --git-path objects/pack/multi-pack-index)"
```

The table holds no objects, and git reads the packs without it.

If git still cannot read, run `git fsck --connectivity-only`. What it reports as missing is really gone from this clone. Do no more work in it until you have the commits back: fetch pushed ones into a fresh clone, and take the others from another clone that has them.

**How it happens.** Git packs a clone by itself after a commit or a fetch. In git 2.54 that work drops its lock when it moves to the background (git 2.55 corrects it), so two worktrees can repack one clone at the same time. That can leave a wrong table, and it can lose new commits for good. Git that Archon or a run on the host starts uses `git gc` for it, as versions before 2.54 do, and the lock of `git gc` holds. This goes for every repository they commit or fetch in.

Your own shell is not covered, and Archon does not change a repository's settings. If you use git 2.54 by hand in a clone that runs share, set the same there:

```bash
git config maintenance.strategy gc
```

## A repository was renamed or transferred

GitHub redirects the old address, so most things go on working. But the project still records the old one: an event under the new name matches no project. `archon doctor` finds this and prints a command such as:

```bash
archon project rename --project <id> --name new-owner/api --repository new-owner/api
```

1. Run the command that doctor printed. It changes the name, the recorded remote, and the remotes in the checkout. The project keeps its runs, items and state.
2. Run `archon doctor` again.

If the command was interrupted, run it again. If doctor says that another project has the new name, an event probably registered it. Archon does not merge projects: remove the new one with `archon project remove`, then run doctor again. If Archon cloned that project, this deletes the clone with any unpushed work.

If doctor could not check the repository, it does not mean that it moved. A repository your credential cannot see looks the same as a deleted one. Look on GitHub.

Then update what else has the old name:

1. In rules you wrote yourself, change the `repository` in event bindings and `launch.inputs` in trigger files. In GitHub App mode, change the entries under `githubApp.tokenRepositories`, and install the App for the new owner.
2. Let the starts that still wait begin first: `archon trigger list` shows them. One that waits under an old rule of a pack is refused when that rule is replaced. The apply then names it, and you start its work by hand.
3. Replace the rules of each pack. Run this in the checkout, with the other flags you used the first time for `...`. Read the plan, and run it again without `--dry-run`:

   ```bash
   archon pack bindings <pack> --repo github.com/new-owner/api --run-as <user-id> ... --apply --dry-run
   ```

   The plan shows each old rule as `replace <new file> (was <old file>)`. What you turned off stays off, and your labellers and timers carry over. If you used your own `--out` folder, pass it again. An old rule or timer that runs with an edit you made by hand refuses the apply, and the message says what to do. A timer you remove for this stays off until you schedule its new file: the plan prints the command.
4. Run `archon trigger check`.

## Report a bug

Run `archon version`, and `archon validate workflows <name>` if a workflow is involved. Take the last 50 lines of `archon workflow logs <run-id>`, and remove what is private: a transcript holds prompts and command output. Then open an issue at https://github.com/coleam00/Archon/issues.
