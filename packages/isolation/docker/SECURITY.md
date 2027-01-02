# Container isolation — security posture

The folder-project **container backend** (`--container`) runs a workflow inside a
Docker container over a read-only bind of the project root plus a writable
overlayfs upper layer. This document states, honestly, what that boundary does and
does **not** protect against, so operators can decide when it is appropriate.

> **One-line summary:** the container backend is an **isolation-hardening** feature
> for a **single-tenant, operator-trusted** deployment — it keeps a _well-behaved_
> agent's writes off the live root until an (approval-gated, Phase C) write-back.
> When it runs in the `native` overlay mode — the **fallback** used on a standard
> rootful daemon (the `fuse` mode is attempted first and is what runs on
> rootless/userns daemons) — it is **NOT** a sandbox against a **malicious or
> prompt-injected** agent.

## Threat model

**In scope (what it does buy you):**

- A well-behaved agent's file writes land in the overlay upper layer, not the live
  project root — so a buggy or mistaken run can't corrupt live business data
  mid-run. The approval-gated **write-back** (Phase C) lets changes land on the
  live root only after review — and the apply is hardened against an adversarial
  overlay even though the review itself assumes a cooperative agent (see
  **Write-back apply hardening** below).
- Host `process.env` never crosses into the container — the container receives
  only the Archon-managed env bag (codebase env + per-user AI creds + GitHub
  token) plus a minimal base. See the env-isolation invariant.
- Resource caps: `--memory`, `--pids-limit`, and `--network bridge|none`.

**Out of scope (what it does NOT buy you):**

- **`native` overlay mode grants CAP_SYS_ADMIN, which is an isolation escape.**
  Native mode runs the container with `--cap-add SYS_ADMIN --security-opt
apparmor=unconfined` because the kernel `mount -t overlay` needs it. With
  CAP_SYS_ADMIN, in-container **root can remount the read-only bind read-write**:

  ```sh
  mount -o remount,rw /mnt/lower   # succeeds under native mode → writes hit the LIVE host root
  ```

  A hostile or prompt-injected agent that reaches a shell (bash/script node, or a
  tool call) can do this and write straight through to the live project root,
  bypassing the overlay entirely. Treat native mode as _isolation for cooperative
  runs_, not containment of an adversary.

- **`docker exec -e` puts secrets in the host process table.** Stored AI
  credentials and tokens are delivered to in-container processes as `-e KEY=VALUE` flags on
  the `docker exec` argv, so they are briefly visible to anything that can read the
  **host** process list (`ps auxe`, `/proc/<pid>/cmdline`) during a node's
  execution. This is acceptable only on a single-tenant host the operator controls.
  A transient in-container env file is a tracked follow-up.

- **A paused or failed run keeps its container and volume.** The container is stopped, and
  both stay until the run is completed, cancelled or abandoned. Archon passes credentials only
  on each `docker exec`, so they are not in the container's own configuration, and a check
  with Claude Code 2.1.211 found no key or token that it had stored. The volume does hold
  the changed files and Claude's session transcripts (`claude-home`), and with them anything
  a node wrote or printed there, a secret included. Abandon a failed run that you will not resume.

- **`$ARTIFACTS_DIR` is the one writable host bind.** The run's artifacts directory
  is bind-mounted read-write at the same absolute path, so a node's screenshots
  and reports land on the host where the engine and the
  operator read them. Everything the container writes there is run output and is
  treated as untrusted data by the host, never executed. In-container root writes
  root-owned files on a rootful Linux daemon. On suspend and destroy, Archon asks the
  daemon who its writes land as, with the same probe the apply uses (below), and
  `chown`s the mount back to the host user only when that is someone else: a rootful
  daemon. Docker Desktop, rootless daemons and Archon running as root get no `chown`,
  which on a rootless daemon would give the files to a subordinate uid. Both steps are
  best-effort: a failed probe logs `isolation.container_artifacts_owner_probe_failed`
  and skips the hand-back, a failed `chown` logs
  `isolation.container_artifacts_chown_failed`, and neither stops suspend or destroy.
  The run's frozen workflow source is a separate read-only bind, never under
  `$ARTIFACTS_DIR`. Because the container can plant symlinks there, the engine's own host writes into `$ARTIFACTS_DIR` (typed
  artifacts and their listings, output spills, checkout manifests, delivered
  credential files) refuse a parent directory that is a symlink and replace a symlinked
  file rather than write through it. These checks see links that exist when the write
  starts; they do not cover a container swapping a directory for a link mid-write.

- **Captured-source integrity is checkpoint detection, not containment.** Archon
  hashes the host capture against the run's pinned identity before dispatching each
  capture-backed read. It refuses a mismatch present then, but a same-UID host process
  can still change files after the check. The check does not cancel parallel nodes,
  close a check-to-exec race, or make native mode safe against a hostile agent.

- **Running as root.** In-container work runs as root under `IS_SANDBOX=1`.
  Combined with the CAP_SYS_ADMIN of native mode, the in-container root is
  powerful; the boundary is the container + the daemon's own confinement, not the
  in-container uid.

- **Build-time installers are version-pinned but not checksum-verified.** The
  runner image pins the base image by digest and pins the Claude/bun/uv **tool
  versions** (`runner.Dockerfile` build args), so a build won't silently pull a
  newer binary. But the vendor installer **scripts** (`claude.ai/install.sh`,
  `bun.sh/install`, `astral.sh/uv/<v>/install.sh`) are fetched over TLS and run as
  root at build time without an independent checksum/signature (they aren't
  published with stable checksums). A compromised installer endpoint could still
  tamper with the built image. Accepted residual for v1; re-evaluate if a
  published-checksum path becomes available.

## Overlay modes and how to get the stronger boundary

The backend starts with `fuse` and permits native fallback only after the runner
reports a failed FUSE mount through its dedicated exit status (78):

| Mode                | Flags                                                    | Remount escape?                                          | Where it mounts                                                                                         |
| ------------------- | -------------------------------------------------------- | -------------------------------------------------------- | ------------------------------------------------------------------------------------------------------- |
| `fuse` (preferred)  | `--device /dev/fuse`, **no** CAP_SYS_ADMIN               | **Closed** — no CAP_SYS_ADMIN, so `remount,rw` is denied | Only where the daemon grants unprivileged FUSE mounts: **rootless Docker** or a **userns-remap** daemon |
| `native` (fallback) | `--cap-add SYS_ADMIN --security-opt apparmor=unconfined` | **Open** — see above                                     | Everywhere (standard rootful daemon)                                                                    |

On a **standard rootful daemon** (e.g. default Docker Desktop, default Docker
Engine), unprivileged FUSE mounts are denied. If the runner starts and reports
that mount failure with exit status 78, the backend falls back to `native` —
meaning the remount escape is present. Startup failures such as a missing
`/dev/fuse` stop preparation instead. To get
the hardened boundary (no CAP_SYS_ADMIN), run the daemon **rootless** or with
**userns-remap**, where the `fuse` mode succeeds and the container never holds
CAP_SYS_ADMIN.

The mode that actually mounted is recorded on the `isolation_environments` row
(`metadata.overlayMode`) and logged (`isolation.container_overlay_fallback` warns
when native is attempted, including the original FUSE failure).

Docker startup failures (including a missing `/dev/fuse`) and readiness timeouts
reject preparation without trying native. Failed Docker inspect or log checks
never authorize native fallback.
Older runner images that report a generic exit status also fail without fallback;
rebuild existing and custom runner images after upgrading Archon to use the
current entrypoint and its dedicated FUSE mount status.

## Write-back apply hardening

The overlay's upper layer is **attacker-controlled** (a compromised in-container
agent chooses the filenames, whiteouts, symlink targets, and modes). The write-back
walk script (`container/overlay.ts`) therefore treat it as hostile input even though the
_approval_ step assumes a cooperative run. Both the summary and apply helpers run in
throwaway containers with `--network none --security-opt no-new-privileges` and
`--cap-drop ALL` (defense-in-depth around the script logic). Each adds back only
what it needs to get past the host user's file modes, because on a rootful Linux
daemon the helper's root is otherwise held to them:

- the **summary** adds `DAC_READ_SEARCH`, so it can read a private (0700) project
  folder; without it a changed file looks absent and is listed as added;
- the **apply** adds `DAC_OVERRIDE`, to create, replace and delete in a folder owned
  by the host user, and `CHOWN`, to hand what it writes to the user who ran Archon.

The helpers still see only the overlay volume (read-only) and the one project root
mount (read-only for the summary); the apply's ownership probe (below) sees only an
empty directory of its own. The apply:

- decodes whiteout names and **rejects** empty / `.` / `..` / slash-containing names
  (a `.wh.` marker whose decoded name is empty would otherwise `rm -rf` the parent);
- **confines** every write/delete under the destination with a parent-directory
  symlink guard (blocks traversal through a pre-existing dest symlink), never
  replaces a live file with a directory or writes under one, and runs
  with `set -f` (noglob) so malicious filenames can't glob-expand;
- reproduces **only** regular files, real directories, and **in-project** symlinks —
  block/char/fifo/socket **special files** are skipped entirely (a planted device
  never lands on the host), and a `(0,0)` overlay-whiteout char device is
  distinguished from a planted real device by its major/minor;
- a regular **setuid/setgid binary DOES land** as a normal file, but its
  setuid/setgid/sticky bits are **stripped** (`chmod u-s,g-s,o-t`) and it is copied by
  **contents only** (no `cp -a`), dropping xattrs (incl. `security.*` capability
  xattrs) — so the file arrives inert, not privilege-escalating. The bits are
  stripped while the helper still owns the file, so it needs no `FOWNER`;
- hands every file, directory and symlink it creates to **the user who ran Archon**
  (its host uid and gid, passed in by the engine) with `chown -h`, never following a
  link, before reporting the path as applied. Whether to do so is asked of the
  daemon, not guessed: before the apply, a container with the apply helper's flags
  creates a file in a directory Archon owns (under `~/.archon/temp`), and the engine
  reads its owner on the host. If the host already sees the Archon user (Docker
  Desktop, rootless daemons, Archon running as root), nothing is handed back. If it
  does not (a rootful daemon), apply hands what it creates to that user. If the
  probe fails, the apply refuses before writing anything. The same probe decides the
  `$ARTIFACTS_DIR` hand-back on suspend and destroy. The overlay cannot choose
  the owner. Where the hand-back runs, a refused `chown` stops the apply at that
  path, as any failed write does;
- **refuses** symlinks whose target escapes the project root (absolute-outside-root
  or a `..`-escaping relative target) — a secret-exfiltration / foothold vector —
  and lists them as skipped in the change summary so the approver sees the refusal.

The change summary and the apply are one walk script run in two modes; the summary
mode performs every check apply does and only skips the writes, so it lists exactly
what apply will do, every skip and its reason included. There is one known exception:
when the overlay holds a delete mark and a new entry at the same path, apply can write
what the summary showed as skipped, or remove what it showed as added, depending on which
of the two the walk meets first. Ordinary work in the container does not leave such a
pair, only an agent that forges the mark does, and apply stays inside the project root. A run whose overlay holds
only skipped entries still raises the write-back gate. Approval is bound to a digest
of the upper contents and the touched live paths. Before writing anything, apply
rechecks that digest; a changed overlay or live path refuses with no writes and opens
a fresh write-back review.

> **Note on native mode:** these guards protect the **write-back apply path**. They
> do **not** re-close the `native`-mode remount escape — an agent with CAP_SYS_ADMIN
> can still write the live root directly during the run, before write-back. The
> engine emits a loud run-start warning when a run lands in native mode.

## Known limitations (not silently wrong)

- **Opaque directory markers** on native overlay use a `trusted.overlay.opaque`
  xattr with no on-disk marker file, so a "replace an entire directory" operation
  may not fully apply in native mode (the walk can't see the xattr). Rare for
  folder-ops file add/modify/delete changes.
- **Hardlinks** in the upper layer are copied as independent files (content
  amplification), not re-linked — a correctness-preserving divergence, not a bug.
- The **SIGKILL grace** on `docker stop` (suspend) means a container killed at the
  grace deadline can under-report; the volume (the overlay) is unaffected.

## Concurrency caveat

Multiple Claude nodes in the same DAG layer share one run container. The
in-container kill targets a per-invocation PID file (not a broad `pkill`), so an
abort of one node does not kill its siblings — but any hostile-agent caveat above
applies per node.

## Review gate

Because native mode is an opt-in feature whose isolation depends on the daemon's
configuration, **any change to the mount strategy, the granted capabilities, the
env-delivery mechanism, the bind topology, or the write-back walk script must
be re-reviewed against this document.** Do not widen capabilities, forward host env,
or relax the apply guards (whiteout-name rejection, dest confinement, special-file
skip, setuid/xattr stripping, symlink-escape refusal) without updating this file and
the threat model above.
