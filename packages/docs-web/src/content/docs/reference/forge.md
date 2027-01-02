---
title: Forge
description: Read this when a workflow or script needs GitHub issues, pull requests or checks, or a forge call failed.
category: reference
area: cli
audience: [user, operator]
sidebar:
  order: 14
---

A forge is where your code is hosted, such as GitHub. Workflows reach it with `archon forge`, which has one operation for each thing they need: read an issue, open a pull request, read checks, merge. A plugin per forge does the work, so a workflow names no vendor.

## Set it up

```bash
archon plugin add coleam00/Archon/plugins/forge-github
gh auth login                       # or GH_TOKEN in ~/.archon/.env
archon forge check --data '{"repo":{"host":"github.com","path":"acme/widgets"},"operations":["pr.view","pr.create"]}'
```

Source installs and Docker come with the GitHub plugin and skip the first line. Other forges need a plugin from their community.

The token is `GH_TOKEN`, then `GITHUB_TOKEN`, then the login of `gh`. **An empty `GH_TOKEN=` or `GITHUB_TOKEN=` line blocks the login of `gh`** when neither has a value; delete both lines. In a run, the run's own token is used, and no `.env` file replaces it. Event sources, waits, the item tracker, the console's reads and, outside a run or chat, `archon forge check` have one more step: with no `gh` login for the host, they use the install's [GitHub App](/adapters/github-app-setup/#what-works-without-a-gh-login). The other `archon forge` operations do not. The token needs write access to contents, issues and pull requests, read access to checks and commit statuses, and Actions write to rerun checks. For an identity of its own, use a [GitHub App](/adapters/github-app-setup/).

## Call it

```bash
archon forge pr.view --data '{"selector":{"kind":"number","ref":{"repo":{"host":"github.com","path":"acme/widgets"},"number":42}}}'
archon forge workitem.comment.upsert --data-file comment.json
archon forge resolve --data '{"remote":"git@github.com:acme/widgets.git"}'
```

- `archon forge --help` lists all operations; the table below has the main ones. `archon forge <operation> --help` prints the exact request and a template to fill in.
- Every call names its repository. Nothing is guessed from the folder you are in. `resolve` turns a Git remote, or with `"web": true` a pull request URL, into the `repo` the others take.
- Put text you wrote, such as a body, in `--data-file`. It then shows in no process list.
- Every answer is one JSON document on stdout. A script node uses `forge()` from `archon:script` instead; see [script nodes](/guides/script-nodes/).

| Group | Operations |
|---|---|
| Issues | `workitem.view`, `.create`, `.close`, `.edit-body`, `.list`, `.opened`, `.search`, `.comments`, `.comment.upsert`, `.label.add`, `.label.remove`, `.labels.set`, `.assignee.add`, `.assignee.remove` |
| Pull requests | `pr.view`, `.create`, `.edit`, `.ready`, `.draft`, `.close`, `.push`, `.merge`, `.merge-state`, `.head`, `.of-commit`, `.files`, `.reviews`, `.review.submit`, `.threads`, `.thread.reply`, `.thread.resolve` |
| Checks | `checks.state`, `checks.commit`, `checks.logs`, `checks.rerun` |
| Repository | `repo.file`, `repo.overview`, `repo.labels.list`, `repo.label.ensure`, `actor.self`, `attachment.put` |

## Check forge access before a run spends

`archon forge check` tells whether the forge will answer, before an agent does an hour of work. Name a `repo`, a `remote`, or only a `host`. With a repository it also makes one real read. With only a `host` it makes none, so it does not show that a GitHub App is installed anywhere. It cannot prove that the token may write.

| `error.kind` | What to do |
|---|---|
| `no_plugin_for_host` | Install the plugin, or map the host as below. For an SSH remote with a port, see [below](#an-ssh-remote-with-a-port) |
| `unsupported_op` | `archon plugin update <id>` |
| `no_credential` | Set the token. The answer names the variable |
| `authorization` | The token expired or lacks a permission, or the GitHub App is not installed on the repository |
| `not_found` | The token cannot see the repository, or the name is wrong |
| `process_failed` or `invalid_response` | A plugin did not start, ended early, did not answer in time or gave an answer that is not valid, or `gh` failed. For a broken plugin, the answer names it and the next step |

A pack that declares its forge needs gets this check at the start of every run, before a worktree is made.

## When a call fails

Exit codes: 0 means it worked. 1 means it failed. **2 means the forge answered but Archon could not record it.** The write may well have happened, so read stdout before you do anything else.

A write tries once and then reads back what it did. Archon never repeats it. The answer says which of four things happened:

| Outcome | Meaning | Next |
|---|---|---|
| `applied` | Done and read back. `changed: false`: it was already so | Go on |
| `refused` | Nothing was written | Fix the reason |
| `verification_failed` | The forge accepted it, but reading back disagreed or failed | Read the state |
| `outcome_unknown` | The answer was lost | **Read before you try again**, or you may write twice |

Creating and commenting are safe to repeat after such a read: `workitem.create` and the comment writes find their earlier result by the `marker` you pass, which is the first line of the body.

**Changing a pull request.** `pr.edit` replaces the title, the body or both. `headRevision` is the commit your text describes: if the pull request is at another commit, the edit is refused.

**Pushing to a pull request.** `pr.push` pushes a commit from your checkout to the pull request's head branch, also when that branch is on a contributor's fork. It never forces.

```bash
archon forge pr.push --data '{"ref":{"repo":{"host":"github.com","path":"acme/widgets"},"number":42},"checkout":"/work/widgets","commit":"<full commit id>","expectedHead":"<full id of the head you built on>"}'
```

| `error.kind` | What to do |
|---|---|
| `maintainer_edits_disabled` | Ask the contributor to allow edits by maintainers, or open a pull request of your own |
| `organization_fork` | GitHub has no maintainer edits on a fork that an organization owns. Open a pull request of your own |
| `head_moved` | Someone pushed. Fetch the new head, build on it and push again with it as `expectedHead` |
| `head_branch_deleted` | Open a pull request of your own |
| `conflict` | The pull request is closed, or the forge rejected the push, for example by a branch rule. The message has the reason |
| `authorization` | The token may not push there, or it expired. Use the token of a user who may push to the base repository |
| `process_failed` | With the outcome `refused`, Git could not push: the forge did not let the token in, or `checkout` is not a Git checkout. The message has Git's own words. With `outcome_unknown`, the answer was lost: make the same call again |
| `timeout` | The push has 100 seconds in all. `mutation.outcome` says whether the commit may have landed |

- Repeating a `pr.push` is safe after any outcome. A commit that is already there answers `changed: false`.
- Your Git config does not apply, so hooks, signing and credential helpers do not run. A proxy or certificate set only there is not used either.
- `expectedHead` is checked just before the push, not in the same step. Git still refuses a push that would drop someone's commit, but a branch deleted in that moment is created again.
- The token of a GitHub App may not be allowed to push to a fork. The push is then refused with `process_failed` or `conflict`. Use the token of a user who may push to the base repository, or open a pull request of your own.

**Merging.** `pr.merge` needs the full commit id that was reviewed, in `conditions.head`. If the pull request moved since, it is refused. Never fill in the new commit to get past that; have it reviewed.

**Rate limits.** A read that fails because the forge is down is tried up to three more times. At a rate limit, a script or bash node waits until the limit resets, for up to 65 minutes, and tries once more. The shell of an agent waits for one minute at most, then gets the refusal with `retryAt`. Outside a run there is no wait.

**Text you post.** Archon replaces the token it uses, and anything in a common vendor's key format, with `[REDACTED]`, also in an example key of full length. It does not find other secrets, such as a database password. The answer then has `textMasked: true`.

**Checks.** "No checks" is not "green". A cancelled run is red on a pull request and says nothing on a branch. `summary.state` is `none`, `pending`, `green`, `red`, `gated` or `unknown`. `approvalPending` and `runsPending` say that CI still has to start, and `required` holds the checks the base branch demands, or `null` when the token may not read them.

**Images.** `attachment.put` stores an image so that a comment can show it. Everyone who can read the repository can see it for as long as the repository exists, also after you delete the branch it is on.

## GitHub Enterprise and other hosts

```bash
# ~/.archon/.env
GITHUB_URL=https://github.example.com
```

```yaml
# ~/.archon/config.yaml
forge:
  hosts:
    github.example.com:
      plugin: github
      token_env: COMPANY_GITHUB_TOKEN     # optional: another variable for the token
```

The key is the host as the Git remote writes it, and never a path: with the port of an HTTPS remote that names one, and without a port for an SSH remote. Only the install's config may name plugins, because a plugin is a program that runs as you. To run one you built, give `command` an absolute path beside `plugin`.

If a plugin named in the config is broken, every forge call fails, on every host. If a broken plugin was only found in the plugins directory or on `PATH`, Archon refuses the hosts that no working plugin serves, rather than treating them as having no forge. `archon doctor` starts the plugins, and its `Forge config` line names each broken one and what happened. `archon plugin list` starts nothing: it shows what is installed and configured, and marks only a broken install. After you add, update or remove a plugin, restart `archon serve`.

### An SSH remote with a port

Port 22 is the same as no port. A port that a plugin itself declares, such as `ssh.github.com:443`, works as it is. Any other port on a host that a plugin serves names the SSH server and not the forge, so Archon does not guess: the call fails with `no_plugin_for_host`, and cleanup keeps the worktrees. Do not add the SSH port to a `forge.hosts` key: a plugin may then call the forge's API on that port. Move the port to your SSH config, and take it out of the remote:

```bash
printf '\nHost git.example.com\n  Port 2222\n' >> ~/.ssh/config
git -C <checkout> remote set-url origin ssh://git@git.example.com/acme/app.git
archon project move --project <id|name|key> --path <checkout>
```

The last command is for a project that is already registered. It records the new address, and the project keeps its runs and worktrees. Use the SSH config of the user that Archon runs as.

To write a plugin for another forge, see [writing a forge plugin](https://archon.diy/contributing/writing-a-forge-plugin/).
