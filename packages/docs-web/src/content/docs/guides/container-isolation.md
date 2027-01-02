---
title: Keep a run away from a live folder
description: Read this when a run on a folder project must not change the live files until you agree, or a container run waits, fails to start or fails to apply.
category: guides
area: isolation
audience: [user]
status: current
sidebar:
  order: 5
---

A run in a [folder project](/guides/worktrees/#a-folder-with-several-repositories) normally changes the live files as it goes. With `--container` it works in a Docker container on a copy-on-write view of the folder. The live files stay as they are until you apply the changes.

It is for **folder projects and Claude nodes only**. A repository uses [worktrees](/guides/worktrees/) instead. A Codex or Pi node refuses the run before any node starts.

## Set it up

You need Docker and a runner image. No image is published, so build it from a clone of the Archon repository, at the version you run:

```bash
git clone https://github.com/coleam00/Archon && cd Archon
bun run build:runner-image       # tags archon-runner:latest
```

Build it again after each Archon update. The image has Claude, git, Bash, Bun and uv.

Limits and the image name go in `~/.archon/config.yaml` or the folder's `.archon/config.yaml`:

```yaml
container:
  image: archon-runner:latest
  network: bridge      # none: no network. Claude needs one to reach its API
  memoryMb: 4096
  pidsLimit: 512
  enabled: false       # true: every run of a folder project uses a container
```

## Run and apply

```bash
archon project add --path ~/ops --folder --name ops
archon workflow run --workflow sort-invoices --project ops --container
```

When the nodes are done and something changed, the run pauses and lists every file it added, changed or deleted. Nothing has reached the folder yet. Answer, then **resume from the command line**:

```bash
archon workflow answer --ref <ref> --choose apply      # or discard
archon workflow resume --run <run-id>
```

- The answer alone does nothing. No server and no wake job continues a container run.
- If the changes or the live files moved after you saw the list, nothing is written and you are asked again.
- A file that Archon will not write, such as one behind a symlink that leaves the project, is listed as skipped.
- While the run waits, its container is stopped and the changes are kept in a Docker volume.

A workflow turns the container on for itself with `enabled`, and skips the question with `write_back: auto`:

```yaml
name: nightly-sort
description: Sort new invoices into folders by month
provider: claude
container:
  enabled: true
  write_back: auto      # the default is approve
nodes:
  - id: sort
    prompt: Move each new file in invoices/inbox to the folder of its month.
```

The choice made at the start wins over the workflow, and the workflow over the config.

## When the run fails

A run that fails, also at a usage limit, stops its container and keeps it with every change so far. `archon workflow resume --run <run-id>` starts it again and goes on from the files of the completed nodes.

- The kept container uses no memory or CPU, but its changes take disk space until the run is completed or you run `archon workflow abandon --run <run-id>`, which deletes both.
- A `restart` is a new run in a new container. It does not delete the old one.
- If the start fails after its container was created but before the run began, the container is removed and `resume` is refused. Correct the cause and `restart` the run. If the container was never created, [do neither](#when-it-does-not-start-or-stays-behind).
- If the container and its volume were removed by hand, the first `resume` finds that out and says so. Only a `restart` or a new run goes on then.

## When applying fails

If writing stops halfway, the live folder may hold **part** of the changes. Archon does not try again by itself. The run fails and keeps the stopped container and its volume. Compare the live folder with the listed changes, make the missing ones by hand, then run `archon workflow abandon --run <run-id>`, which throws the kept changes away.

With `write_back: auto`, resuming the run applies them again.

## What works differently inside

- Write reports to `$ARTIFACTS_DIR`. It is a real folder on the host and survives the container. What goes to `$STATE_DIR` is lost.
- A workflow with a `wait:` node is refused before a container is made. `archon workflow pause` works.
- A script cannot call Archon: the forge, state, items and notices are not there. `input()` and `emit()` work.
- The container gets the project's variables and the credentials Archon manages, not the rest of your environment.
- Each container has its own network, so servers in two runs do not collide on a port.
- A skill must be in the project's `.claude/skills`. Your personal ones are not visible.

## What it does not protect against

This keeps a well-behaved agent's changes out of the live folder. **It is not always a sandbox against a hostile one.** On a standard Docker install, Archon usually has to give the container a privilege (`CAP_SYS_ADMIN`) that lets root inside it write to the live folder. Only rootless Docker, or one that remaps user ids, avoids that.

On a Mac, a container can reach the services on your machine under `host.docker.internal`, also those that listen only on `127.0.0.1`. An Archon server without web login takes such a request for the operator's. Stop the server while the run works, or turn on web login. The login helps only if it guards the API (`ARCHON_WEB_AUTH_REQUIRED` is not `false`) and `ARCHON_WEB_AUTH_HEADER` is not set, because the container can send that header itself. With `network: none` the container reaches nothing, but then Claude cannot work in it either.

Credentials are also visible for a moment in the host's process list. Read [`SECURITY.md`](https://github.com/coleam00/Archon/blob/dev/packages/isolation/docker/SECURITY.md) before you run work you do not trust.

## When it does not start, or stays behind

- `container_unavailable`: Docker cannot be reached, or the image is missing. The run never falls back to the host.
- A missing `/dev/fuse`, or an image from an older Archon, also stops the start. Build the image again.
- If a run failed because its container could not be created, do not `resume` or `restart` it: both can run its steps **on the live folder**. Start it again with the original command, including `--container`.
- `archon workflow attention` lists a `container_leaked` item when Archon could not remove a container. `archon workflow release-container --run <run-id>` tries again.
- `archon isolation list` shows the containers, and `archon isolation cleanup --days <n>` removes old ones that no run can still use. The container of a [failed run](#when-the-run-fails) is not one of them.
