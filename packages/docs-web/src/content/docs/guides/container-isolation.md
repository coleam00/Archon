---
title: Container Isolation
description: Run folder-project workflows inside an overlay-isolated Docker container with governed, approval-gated write-back to the live root.
category: guides
area: workflows
audience: [user]
status: current
sidebar:
  order: 12
---

[Folder projects](/guides/multi-repo-projects/) — directories with or without git, where Archon applies no git machinery — run **in place** at the live root by default: every write lands immediately. That is honest but ungoverned, and unsafe for unattended automation against real client data. **Container isolation** runs the whole workflow inside a Docker container over a **read-only mount of the project root plus a writable overlay upper layer**, so nothing touches the live folder until you approve it.

This is folder-project-only. Repo projects use [git worktrees](/guides/worktrees/) and are unaffected. Each container has its own network, so a server one run starts doesn't collide with another run's; runs on the host share ports (see [Ports on the host](/guides/worktrees/#ports-on-the-host)).

## How it works

```
prepare → container (root mounted read-only, overlay upper on a per-run volume)
   claude + bash/script nodes all run INSIDE via `docker exec`
   env = the Archon-managed bag + auth only (never the host process.env)
        │
      … operator pause or blocked on a sub-run?  →  docker stop (0 RAM while stopped)  →  resume → docker start
        │
   nodes done → WRITE-BACK WAIT: overlay diff summarized, run pauses at an attention wait
                docker stop (0 RAM while stopped)
        │
   answer apply   → resume → diff applied to the live root → run completed
   answer discard → resume → diff discarded, live root untouched → run completed (noted)
        │
   run ends → container + volume removed, then the end is recorded
```

The diagram shows normal pauses. A container run refuses authored `wait:` nodes, so its mid-run pauses are an operator pause (`archon workflow pause`) and a parent blocked on a `workflow:` child. Failed resume setup or suspension can leave the container running; see [Pause economics](#pause-economics).

The overlay's upper layer **is** the diff by overlayfs construction, so computing what changed is a directory walk, not a tree comparison. Claude nodes run via the SDK's `spawnClaudeCodeProcess` hook into `docker exec`; `bash:`/`script:` nodes exec in the same container rather than silently falling back to host execution.

## Prerequisites

1. **Docker** running on the host (Engine ≥ 20.10 / Docker Desktop).
2. **The runner image**, built from the current in-repo Dockerfile:

   ```bash
   bun run build:runner-image
   ```

   This tags `archon-runner:<version>` and `archon-runner:latest` (the default). It bakes in the Claude native binary, git, bash, bun, uv, and `fuse-overlayfs`.

   Rebuild existing runner images after upgrading Archon, including custom images with their own tags. The current entrypoint reports FUSE mount failure with exit status 78; older entrypoints that return a generic status cannot authorize native fallback.

## Running

```bash
# Register the folder once, then run in a container
bun run cli project add --path /path/to/ops-root --folder --name ops-root
bun run cli workflow run --workflow my-workflow --project ops-root --container --message "reorganize the invoices"
```

You'll see the container come up, nodes execute inside it, and — when the run finishes with changes — a **write-back wait**: an [attention wait](/reference/workflow-language/#attention-waits) that the engine raises itself, carrying the change summary and two choices, `apply` and `discard`:

```
Container run finished — review the changes before they touch the live folder.
7 change(s): 3 added, 3 modified, 1 deleted, 0 symlink(s):
  + `invoices/2026-06/summary.md`
  ~ `invoices/index.md`
  - `invoices/stale.tmp`
  … and 3 more
Answer apply to write these changes to the live folder, or discard to drop them (the live folder stays untouched).
```

It sits in the attention queue (`archon workflow attention`, the Web UI) like any attention wait. Answer it with [`workflow answer`](/reference/cli/#workflow-answer), passing the ref the pause notice or `workflow attention` shows, then continue the run from the CLI:

```bash
bun run cli workflow answer --ref <run-id>:<occurrence> --choose apply    # or --choose discard
bun run cli workflow resume --run <run-id>   # applies the diff to the live root, or discards the overlay, then completes
```

The answer only records the decision, as it does for every wait on a container run, and says to continue with `workflow resume`. The apply is claimed once: a second answer is refused, and a resume never applies twice. The overlay volume is kept while the wait is open and removed when the run completes, before its completed status is written. `archon workflow resume --run <run-id>` before an answer is refused and tells you to answer first, so nothing is applied without a decision.

Directories the run creates are listed with a trailing `/`. Where the live folder has a file at a path the run made a directory, the file is kept and the directory and its contents are listed as skipped. The wait is skipped only when the overlay holds no changes and nothing apply would skip. Entries apply refuses, such as a file under a path that is a symlink in the live folder or a symlink pointing outside the project, are listed as skipped in the summary. Set `container.write_back: auto` on a workflow to apply without pausing (logged, for unattended jobs).

An approval is bound to the overlay and live paths the summary described. If either changes while the wait is open, the approved apply writes nothing: the run opens a new write-back wait showing the current summary, so you review and answer again. An answer recorded by a binary that predates this check also opens a fresh wait instead of applying.

An approved apply that fails partway — after its writable helper started — is not retried on resume, because the live folder may already hold part of the diff. The run fails with what the apply reported and keeps the container and overlay volume: compare the live folder with the overlay, apply the missing writes and deletions by hand, then `archon workflow abandon --run <run-id>` to discard the overlay. A `container.write_back: auto` run gets the same failure and re-applies on resume.

## Pause economics

On a normal pause, including unreadable-source recovery before or inside the DAG, an operator pause or a parent blocked on a `workflow:` child mid-run, or the write-back wait at the end, Archon **`docker stop`s the container**. Once stopped, a multi-day wait costs ~0 CPU/RAM. Failed resume setup or suspension can leave the container running, as described below. An answer only records the decision; `archon workflow resume --run <run-id>` rediscovers the container by its `diy.archon.env-id` label and `docker start`s it (or recreates one over the persisted upper volume if the container is gone). If the volume itself is gone — the only place the un-applied work lived — resume **fails loudly** rather than silently restarting from an empty overlay.

The CLI acquires the run's authoritative resume claim before restarting its container, including write-back-only continuations. A stale or competing attempt that loses admission cannot restart or suspend the container. If restart or container credential setup fails before execution, the engine marks the admitted run failed and surfaces the setup error. The overlay and write-back decision remain available for ordinary failed-run resume; the prior pause reason is cleared and failed nodes replay on retry. During setup, SIGINT and SIGTERM wait for the in-flight operation to settle, then fail the admitted run before exiting with an error. Setup can fail or be interrupted after restart succeeds; in that case the container may remain running, and its overlay is preserved.

Unreadable-source suspension uses a one-second Docker stop grace and a two-second timeout per Docker call (ownership restoration, stop, and failure inspection), keeping Docker work under the file store's ten-second lock wait. Other pauses retain Docker's default stop grace.

Stopping is best-effort: a backend failure is logged and reported to the operator, and the run stays paused for retry. No `container_stopped` event is emitted on failure; the container may keep consuming resources until resume or teardown.

Container pauses are only resumable **from the CLI**, where the Docker backend is wired. An answer from any surface, the CLI included, records the decision and does not continue the container; its reply names the command that does (`continuation.resumeCommand`, with `continuation.kind: "not_continuable"`, in the HTTP and `--json` result). The run stays paused until you run `archon workflow resume --run <run-id>` from the CLI in the same project, which applies or discards what was answered. Do not re-send the answer: it is already recorded.

A run that an older version paused at the earlier write-back approval gate, before write-back became an attention wait, is not continued: attention lists it as `unreadable` with reason `removed_approval_gate`, and only `archon workflow abandon --run <run-id>` ends it. Apply or discard its work on the older version before upgrading.

## Selection and configuration

Precedence: the start's own choice (`--container` on the CLI, `container` on [`POST /api/run/start`](/reference/api/#start-a-run) and chat) > workflow `container.enabled` > config `container.enabled` > off. Every start of a folder project decides the same way: the console, HTTP, chat, triggers and `archon workflow restart` (which keeps a container run in a container). A start that needs a container on a host that cannot reach Docker, or that lacks the runner image, is refused before it takes a slot, with reason `container_unavailable` and the Docker error, and nothing runs; it never falls back to running on the host. Once the run ends its container and volume are removed, unless it paused or its write-back did not complete. The engine executing the run removes them before it writes the run's end, whichever process drained the run, so a run that `workflow wait` or `workflow get` reports as ended has no container left. A failed removal is retried a few times with backoff. If it still fails, the run keeps its own outcome and `workflow wait` still returns; the failure is recorded on the run as a `workflow_cleanup_warning` event, and [`workflow attention`](/reference/cli/#workflow-attention) lists the container as a `container_leaked` item until it is gone. [`archon workflow release-container --run <run-id>`](/reference/cli/#workflow-release-container) retries the removal. A trigger file cannot set the choice; its starts follow the workflow and the config. See [configuration](/reference/configuration/#container-isolation-folder-projects) for the `container:` config block (image, network, memory, pids) and the `container.write_back` workflow policy.

`archon isolation list` shows active container environments with their age. `archon isolation cleanup --days <n>` reaps containers and volumes created `n` or more days ago only when no claimable run owns the environment and platform policy permits removal. It preserves containers for pending, running, paused, and resumable failed runs, including failed resume setup. The displayed run status or `no run (orphan)` label does not establish eligibility: cleanup checks run metadata, conversation links, and same-codebase checkout paths. If that ownership lookup fails, cleanup reports the error and skips removal. To discard a failed run and its retry overlay, use `archon workflow abandon --run <run-id>`.

## Provider support

| Provider | In-container | Notes |
|----------|:---:|-------|
| **Claude** | ✅ | Spawns its CLI via `docker exec`; the binary is baked into the runner image. |
| **Codex** | 🔜 | Needs an in-container spawn of `codex app-server` + the binary in the image; `CODEX_HOME/auth.json` on the upper volume. Fails fast today via the `containerExec` capability. |
| **Pi** | 🔜 | In-process harness; needs a container tool-transport (Flue-style) or an in-image shim. |
| **Community** | 🔜 | Declare `containerExec: true` and implement their own exec-in-container translation against the `ExecutionContext` contract. |

A non-Claude node in a container run **fails fast before any node executes**, naming the provider and the `containerExec` capability — never a silent host escape.

## Security posture

The container is the isolation boundary: read-only lower bind + overlay upper on a VM-local volume + Archon-managed env only (the host `process.env` never crosses) + approval-gated write-back. The apply is the **one** moment the live root is written.

Overlay mount mode is chosen least-privilege-first: `fuse-overlayfs` (only `--device /dev/fuse`, no `CAP_SYS_ADMIN`) is attempted first and works on rootless / userns-remap daemons. Native fallback requires the runner to report a FUSE mount failure with exit status 78. Docker startup failures, including a missing `/dev/fuse`, readiness timeouts, unconfirmed exit status, and failed log checks stop preparation without fallback. A transient inspection failure can recover: a later inspection confirming exit 78 permits fallback. On a standard rootful daemon, a confirmed FUSE mount failure permits `native` (kernel overlay + `CAP_SYS_ADMIN`), which lets in-container root remount the read-only lower — so `native` is isolation-hardening, **not** a sandbox against a hostile agent. The full threat model, the `native` caveat, and the `docker exec -e` secrets-in-`ps` limitation are documented in `packages/isolation/docker/SECURITY.md` — read it before running untrusted work.

Two Archon-owned host directories are bound into the container at their host paths: the run's frozen workflow source, read-only, and `$ARTIFACTS_DIR`, read-write. The artifacts bind is what lets an in-container node leave screenshots or reports where the engine and the operator read them. It is the only host directory the container can write; its contents are run output and the host never executes them. Archon's own host writes into it refuse a symlinked parent directory and replace a symlinked file instead of writing through it, so a link planted by a node cannot redirect an engine write elsewhere on the host. On a rootful Linux daemon the container's root user owns what it writes there, so when the container is suspended or destroyed Archon asks the daemon who its writes land as and, when that is not the host user, restores host ownership. Docker Desktop and rootless daemons already write as the host user and get no `chown`. This is best-effort: a failed probe is logged as `isolation.container_artifacts_owner_probe_failed` and skips the hand-back, a failed `chown` is logged as `isolation.container_artifacts_chown_failed`, and neither stops suspension or destruction.

Before a named script or other capture-backed read is dispatched, Archon hashes the host capture and compares it with the run's pinned source identity. This refuses a mismatch present at that checkpoint; it does not close the check-to-exec race, contain a same-UID host process, or cancel parallel nodes already running.

## macOS / Linux notes

The overlay upper/work dirs live on a VM-local named volume, never a host bind mount (a host-bind upperdir hits `EACCES` on macOS). The merged overlay is mounted at the **same absolute path** as the host cwd, so `working_path` and every path substitution are unchanged inside the container. On a standard Docker Desktop / rootful Engine daemon, `native` (CAP_SYS_ADMIN) is available only after the runner starts and reports the dedicated FUSE mount failure status; a missing `/dev/fuse` stops the run before that point.
