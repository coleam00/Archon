---
title: GitHub comments
description: Read this when Archon should answer on GitHub issues and pull requests, or a comment gets no reply.
category: adapters
area: adapters
audience: [user, operator]
sidebar:
  order: 2
---

With this connected, you write `@archon ...` in a comment on an issue or pull request, and Archon answers there or starts a run. It needs `archon serve` at an address GitHub can reach.

You do not need it to let runs read and write GitHub. That is the [forge plugin](/reference/forge/). To start work from a label or a new issue without a public address, use [event sources](/guides/event-sources/).

**For a team, set up a [GitHub App](/adapters/github-app-setup/) instead** of the token on this page. The App comments under its own name, and one webhook covers all repositories. With a token, comments appear under your account.

## Set it up

1. Give the server a public address: [public URL](/deployment/public-url/). For a trial, `ngrok http 3090` or `cloudflared tunnel --url http://localhost:3090` gives a temporary one.
2. In `~/.archon/.env`:

   ```ini
   GH_TOKEN=ghp_...
   WEBHOOK_SECRET=<output of: openssl rand -hex 32>
   GITHUB_ALLOWED_USERS=alice,bob
   ```

   **Without `GITHUB_ALLOWED_USERS`, everyone who can comment can use the bot**, on a public repository the whole world.
3. On a release binary: `archon plugin add coleam00/Archon/plugins/forge-github`. Runs on pull requests need it.
4. Restart `archon serve`.
5. Add the webhook to each repository, with the same secret:

   ```bash
   gh api repos/OWNER/REPO/hooks --method POST \
     -f "config[url]=https://archon.example.com/webhooks/github" \
     -f "config[content_type]=json" \
     -f "config[secret]=$WEBHOOK_SECRET" \
     -f "events[]=issue_comment" -f "events[]=issues" \
     -f "events[]=pull_request" -f "events[]=check_run"
   ```

`check_run` only makes runs that wait for CI wake sooner.

## Use it

```
@archon why does the login test fail?
@archon /workflow run explain How are errors handled here?
```

- **Only comments count.** A mention in the text of an issue or pull request is ignored.
- The bot answers to `botName` from the config, default `Archon`. `GITHUB_BOT_MENTION` changes it.
- The first mention registers the repository. If you registered a checkout of it before, that one is used. Otherwise Archon clones it.
- Later comments continue the same conversation.
- **On an issue,** runs share the conversation's worktree.
- **On a pull request,** a run works on a copy of its latest commit. **It does not push to the pull request's branch.** A fix arrives as a branch or pull request of its own. To work on the branch itself, start the run with `archon workflow run ... --branch <branch>`.
- A run comments when it starts, asks its questions, and ends. Only its starter or an admin may answer.
- **On a public repository everyone reads the answers.** Archon masks the keys it knows or recognises, not every secret: see [security](/reference/security/#secrets).

## GitHub Enterprise

Set `GITHUB_URL=https://github.example.com` (only scheme, host and port), and map the host for the forge plugin as [forge](/reference/forge/) shows. The webhook goes to the same path. Cleanup of merged worktrees asks through `gh`, so log it in there too: `gh auth login --hostname github.example.com`.

## No reply

1. Look at the webhook's deliveries in the repository's settings. No delivery: the event is not selected. A connection error: GitHub does not reach the server. An error about the signature: the secrets differ.
2. The address must end in `/webhooks/github`, and no proxy login may stand in front of it.
3. Is the writer in `GITHUB_ALLOWED_USERS`? Others are ignored without an answer.
4. Without both a token and `WEBHOOK_SECRET`, the bot is off. The server says so in its log at startup.
5. A body over 32 MiB is refused with 413.
