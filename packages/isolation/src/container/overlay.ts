/**
 * Overlay upperdir walk → change summary + write-back apply (container backend).
 *
 * By overlayfs construction the upper layer IS the diff relative to the read-only
 * lower (the live project root): every regular file in the upper is an add or a
 * modify, every whiteout is a delete. So computing the change set is a directory
 * WALK of the upperdir, not a tree comparison.
 *
 * SECURITY — the apply is the ONE place the live root is written, and the overlay
 * contents are attacker-controlled (a compromised in-container agent). The walk
 * script is therefore hardened against adversarial overlays:
 *  - whiteout names are decoded and REJECTED when empty / `.` / `..` / containing a
 *    slash (a `.wh.` → empty name would `rm -rf` the parent; `.wh...` → `..`);
 *  - every write/delete target is confined under the destination via a
 *    parent-directory symlink guard (blocks dest-symlink traversal), with `set -f`
 *    (noglob) so malicious filenames can't glob-expand;
 *  - apply reproduces ONLY regular files, real directories, and in-project symlinks
 *    — block/char/fifo/socket special files are skipped (a planted device or a
 *    setuid binary must never land on the host);
 *  - reproduced files get their setuid/setgid/sticky bits stripped and are copied
 *    by CONTENTS ONLY (no `cp -a`, so xattrs — incl. `security.*` caps — are
 *    dropped); everything apply creates is then handed to the Archon user;
 *  - symlinks whose target escapes the project root are REFUSED (a secret-exfil /
 *    foothold vector) and listed as skipped in the summary so the approver sees them.
 * The summary and the apply are ONE walk run in two modes (`buildWalkScript`), so
 * every refusal above is decided once and the summary lists exactly what apply does.
 * The approval is bound to a digest of the upper and touched live paths; apply checks
 * it before writing anything and refuses with `WriteBackDriftError` when either changed.
 * Both helper containers run with `--network none --security-opt no-new-privileges`
 * and drop every capability except the few their mode needs (`helperHardening`),
 * as defense-in-depth around the script logic.
 *
 * The script is parameterized (`$1`=upperdir, `$2`=live root, `$3`=project root;
 * apply also reads `$4`=the `uid:gid` to hand what it creates to, or empty)
 * and use only portable POSIX tools (no `stat -c` / `realpath -m`) so they run
 * identically in the debian runner image AND under `bash` in the unit tests.
 *
 * Known limitations (documented, not silently wrong): native-overlay OPAQUE
 * directory markers use an xattr with no on-disk marker file, so "replace an entire
 * directory" may not fully apply on native mode; overlay hardlinks are copied as
 * independent files (content amplification, not a correctness bug); the SIGKILL
 * grace on `docker stop` can under-report. See SECURITY.md.
 */

import type {
  OverlayChangeSummary,
  WriteBackApplySummary,
} from '@archon/workflows/container-context';
import {
  WriteBackApplyUncertainError,
  WriteBackDriftError,
} from '@archon/workflows/container-context';
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { lstat, mkdir, mkdtemp, readdir, readlink, rm } from 'node:fs/promises';
import { join, resolve, sep } from 'node:path';
import { createLogger, getArchonTempPath } from '@archon/paths';
import type { HostIdentity } from '../backends/container';
import type { DockerExecOptions, DockerRunner } from './docker-exec';
import { extractDockerError } from './docker-exec';
import { IsolationFailure } from '../errors';

const log = createLogger('isolation.overlay');

/** Cap on per-category file lists in the summary; `truncated`/`totalCount` carry the rest. */
const SUMMARY_ENTRY_CAP = 200;

/** overlayfs upperdir subpath inside the per-run volume (see entrypoint.sh). */
const UPPER_DATA_SUBPATH = 'data';

/**
 * The only capabilities each helper keeps. The helpers run as root, and on a rootful
 * Linux daemon root without the DAC capabilities is held to ordinary file modes, so
 * it cannot see into or write a project folder owned by the host user.
 *  - summary: DAC_READ_SEARCH, to read a private (0700) live root. Without it a
 *    changed file looks absent and is reported as added.
 *  - apply: DAC_OVERRIDE, to create, replace and delete in a folder the host user
 *    owns; CHOWN, to hand what it writes to the Archon user. Not FOWNER: the
 *    walk strips setuid bits while the helper still owns the new file, then chowns.
 * Listed in packages/isolation/docker/SECURITY.md, which must change with this.
 */
const HELPER_CAPS: Record<OverlayWalkMode, readonly string[]> = {
  summary: ['DAC_READ_SEARCH'],
  apply: ['DAC_OVERRIDE', 'CHOWN'],
};

/**
 * Hardening flags for a helper container: every capability dropped except its
 * mode's `HELPER_CAPS`, no network, and no privilege escalation, so a bug in the
 * walk script can't be leveraged by the (attacker-controlled) overlay contents.
 */
function helperHardening(mode: OverlayWalkMode): string[] {
  return [
    '--cap-drop',
    'ALL',
    ...HELPER_CAPS[mode].flatMap(cap => ['--cap-add', cap]),
    '--network',
    'none',
    '--security-opt',
    'no-new-privileges',
  ];
}

export interface OverlayHelperTarget {
  /** The per-run upper volume name (`archon-<id>-upper`). */
  volume: string;
  /** The host project root — the overlay lower AND the write-back destination. */
  hostRoot: string;
  /** Runner image tag (has bash + coreutils). */
  image: string;
}

/** A decoded record emitted by the walk script (`<TAG>\t<field>[\t<field>…]`). */
interface WalkRecord {
  tag: string;
  fields: string[];
}

function parseRecords(stdout: string): WalkRecord[] {
  const out: WalkRecord[] = [];
  for (const rec of stdout.split('\0')) {
    if (!rec) continue;
    const parts = rec.split('\t');
    const tag = parts[0];
    if (tag === undefined) continue;
    out.push({ tag, fields: parts.slice(1) });
  }
  return out;
}

/** The summary plus, when the walk was asked for one, the digest of the reviewed live state. */
export interface OverlayInspection {
  summary: OverlayChangeSummary;
  reviewDigest?: string;
}

/**
 * Walk the overlay and classify every change against the live root, also digesting the
 * upper fingerprints and every touched live path. The digest is what a write-back approval
 * is bound to. Read-only helper (volume + lower both `:ro`). See file header for the guards.
 */
export async function inspectOverlayChanges(
  docker: DockerRunner,
  target: OverlayHelperTarget,
  withReviewDigest: true
): Promise<OverlayInspection & { reviewDigest: string }>;
export async function inspectOverlayChanges(
  docker: DockerRunner,
  target: OverlayHelperTarget,
  withReviewDigest: false
): Promise<OverlayInspection>;
export async function inspectOverlayChanges(
  docker: DockerRunner,
  target: OverlayHelperTarget,
  withReviewDigest: boolean
): Promise<OverlayInspection> {
  const mode = 'summary';
  let stdout: string;
  try {
    ({ stdout } = await docker([
      'run',
      '--rm',
      ...helperHardening(mode),
      // Bypass the runner image ENTRYPOINT (the overlay-mount entrypoint that needs
      // ARCHON_WORKSPACE_PATH) — this helper only reads the volume, no overlay mount.
      '--entrypoint',
      'bash',
      '-v',
      `${target.volume}:/upper:ro`,
      '-v',
      `${target.hostRoot}:/lower:ro`,
      target.image,
      '-c',
      buildWalkScript(mode, withReviewDigest),
      'archon-overlay',
      `/upper/${UPPER_DATA_SUBPATH}`,
      '/lower',
      target.hostRoot,
    ]));
  } catch (err) {
    if (!(err instanceof IsolationFailure)) throw err;
    throw new Error(`Failed to inspect the overlay diff: ${extractDockerError(err)}`, {
      cause: err,
    });
  }

  const records = parseRecords(stdout);
  return {
    summary: summarizeRecords(records),
    ...(withReviewDigest ? { reviewDigest: await reviewDigest(target.hostRoot, records) } : {}),
  };
}

type LiveEntry =
  | { kind: 'absent' }
  | { kind: 'file'; sha256: string }
  | { kind: 'symlink'; target: string }
  | { kind: 'directory'; entries: { name: string; entry: LiveEntry }[] }
  | { kind: 'other'; mode: string }
  | { kind: 'unreadable'; code: string };

function insideRoot(root: string, relative: string): string | null {
  const base = resolve(root);
  const full = resolve(base, relative.replace(/\/+$/, ''));
  return full === base || full.startsWith(`${base}${sep}`) ? full : null;
}

async function fileSha256(path: string): Promise<string> {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  return hash.digest('hex');
}

async function liveEntry(root: string, relative: string): Promise<LiveEntry> {
  const full = insideRoot(root, relative);
  if (full === null) return { kind: 'unreadable', code: 'outside_root' };
  try {
    const stat = await lstat(full);
    if (stat.isSymbolicLink()) return { kind: 'symlink', target: await readlink(full) };
    if (stat.isFile()) return { kind: 'file', sha256: await fileSha256(full) };
    if (stat.isDirectory()) {
      const names = (await readdir(full)).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
      const entries = [];
      for (const name of names)
        entries.push({ name, entry: await liveEntry(root, join(relative, name)) });
      return { kind: 'directory', entries };
    }
    return { kind: 'other', mode: String(stat.mode) };
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return code === 'ENOENT' ? { kind: 'absent' } : { kind: 'unreadable', code: code ?? 'error' };
  }
}

/**
 * The digest of what the summary classified and what the touched live paths hold. Upper
 * `F` record — one aggregate over every upper file — lets a change to the frozen overlay
 * after the review differ too.
 */
async function reviewDigest(root: string, records: readonly WalkRecord[]): Promise<string> {
  const rendered = records
    .map(({ tag, fields }) => [tag, ...fields] as const)
    .sort((a, b) => (a.join('\0') < b.join('\0') ? -1 : a.join('\0') > b.join('\0') ? 1 : 0));
  const touched = new Set(
    records
      .filter(({ tag }) => tag === 'A' || tag === 'M' || tag === 'D' || tag === 'L')
      .map(({ fields }) => fields[0] ?? '')
      .filter(path => path !== '')
  );
  const live = [];
  for (const path of [...touched].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)))
    live.push([path, await liveEntry(root, path)] as const);
  return createHash('sha256')
    .update(JSON.stringify({ records: rendered, live }))
    .digest('hex');
}

function summarizeRecords(records: WalkRecord[]): OverlayChangeSummary {
  const added: string[] = [];
  const modified: string[] = [];
  const deleted: string[] = [];
  const symlinks: { path: string; target: string }[] = [];
  const skipped: { path: string; reason: string }[] = [];
  let total = 0;

  for (const { tag, fields } of records) {
    const path = fields[0] ?? '';
    switch (tag) {
      case 'A':
        total++;
        pushCapped(added, path);
        break;
      case 'M':
        total++;
        pushCapped(modified, path);
        break;
      case 'D':
        total++;
        pushCapped(deleted, path);
        break;
      case 'L':
        total++;
        pushCapped(symlinks, { path, target: fields[1] ?? '' });
        break;
      case 'S':
        pushCapped(skipped, { path, reason: fields[1] ?? 'skipped' });
        break;
    }
  }

  const listed = added.length + modified.length + deleted.length + symlinks.length;
  return {
    added,
    modified,
    deleted,
    symlinks,
    skipped,
    truncated: total > listed,
    totalCount: total,
  };
}

/** Refuse the apply when the live paths no longer match the state the approval reviewed. */
async function assertReviewedLiveState(
  docker: DockerRunner,
  target: OverlayHelperTarget,
  expectedReviewDigest: string | undefined
): Promise<void> {
  if (expectedReviewDigest === undefined) return;
  const current = await inspectOverlayChanges(docker, target, true);
  if (current.reviewDigest !== expectedReviewDigest) throw new WriteBackDriftError();
}

/**
 * Apply the overlay diff onto the live project root — the ONE moment the live root
 * is written. Mounts the volume `:ro` at `/upper` and the live root `:rw` at
 * `/dest`. Fails LOUD (non-zero exit) on any per-file error so a partial apply
 * throws with the records that landed rather than silently half-applying — and the
 * caller preserves the volume so nothing is lost.
 *
 * `owner` is who everything apply creates is handed to, from `daemonWriteOwner`, or
 * `undefined` where the daemon already gives the helper's writes to the host user.
 */
export async function applyOverlayChanges(
  docker: DockerRunner,
  target: OverlayHelperTarget,
  owner: HostIdentity | undefined,
  expectedReviewDigest?: string
): Promise<WriteBackApplySummary> {
  await assertReviewedLiveState(docker, target, expectedReviewDigest);
  // From here the writable helper may already have touched the live root, so no failure is
  // provably empty: each one says the attempt may have written, and the caller must neither
  // retry it nor discard the overlay that holds the rest of the diff.
  try {
    return await applyReviewedOverlayChanges(docker, target, owner);
  } catch (err) {
    if (err instanceof WriteBackApplyUncertainError) throw err;
    throw new WriteBackApplyUncertainError(
      `Write-back apply failed after it started writing (inspect and reconcile manually): ${
        err instanceof Error ? err.message : String(err)
      }`,
      { cause: err }
    );
  }
}

/** The apply itself, once the reviewed state has been checked. */
async function applyReviewedOverlayChanges(
  docker: DockerRunner,
  target: OverlayHelperTarget,
  owner: HostIdentity | undefined
): Promise<WriteBackApplySummary> {
  const mode = 'apply';
  let stdout: string;
  let stderr: string;
  try {
    ({ stdout, stderr } = await docker([
      'run',
      '--rm',
      ...helperHardening(mode),
      '--entrypoint',
      'bash',
      '-v',
      `${target.volume}:/upper:ro`,
      '-v',
      `${target.hostRoot}:/dest`,
      target.image,
      '-c',
      buildWalkScript(mode),
      'archon-overlay',
      `/upper/${UPPER_DATA_SUBPATH}`,
      '/dest',
      target.hostRoot,
      owner ? `${String(owner.uid)}:${String(owner.gid)}` : '',
    ]));
  } catch (err) {
    if (!(err instanceof IsolationFailure)) throw err;
    const detail = extractDockerError(err);
    const processError = err.cause;
    const partial =
      processError instanceof Error &&
      'stdout' in processError &&
      typeof processError.stdout === 'string'
        ? processError.stdout
        : '';
    const completed = parseRecords(partial).filter(r => COMPLETED_TAGS.has(r.tag)).length;
    throw new WriteBackApplyUncertainError(
      `Write-back apply failed partway (${completed} path(s) confirmed completed on the live ` +
        `root; the failing path may already have changed; inspect and reconcile manually): ${detail}`,
      { cause: err }
    );
  }

  let filesApplied = 0;
  let filesDeleted = 0;
  const warnings: string[] = [];
  for (const { tag, fields } of parseRecords(stdout)) {
    if (tag === 'D') filesDeleted++;
    else if (COMPLETED_TAGS.has(tag)) filesApplied++;
    else if (tag === 'S') warnings.push(`skipped ${fields[0] ?? ''}: ${fields[1] ?? 'refused'}`);
  }
  // The helper also prints refusals/skips to stderr for the operator log.
  if (stderr.trim()) warnings.push(...stderr.trim().split('\n'));
  log.info({ filesApplied, filesDeleted, volume: target.volume }, 'isolation.overlay_applied');
  return { filesApplied, filesDeleted, warnings };
}

/**
 * Who a host-visible write by this daemon's containers must be handed to, or
 * `undefined` when nobody. Asked of the daemon rather than guessed from the
 * platform, a uid map or a folder owner: a helper creates a file in a directory
 * Archon owns, and the host reads its owner. When the host sees `hostUser`, the
 * daemon already gives container root's writes to the host user (Docker Desktop,
 * rootless, Archon running as root) and nothing is handed back. Otherwise (a
 * rootful daemon) the writes must be handed to `hostUser`. `hostUser` is
 * `undefined` where the host has no uids (Windows), and then nothing is asked.
 *
 * The helper runs with the apply's flags: on a rootful daemon it needs
 * DAC_OVERRIDE to write into the host user's directory. Uid mapping is a property
 * of the daemon, not of capabilities, so the answer holds for the run container's
 * root writes too (the runner image sets no USER and isolation never sets one).
 *
 * Two callers read it and say what a failure means: `applyChanges` refuses the
 * apply before it writes, and the artifacts hand-back on suspend and destroy logs
 * and skips. A failed probe throws.
 */
export async function daemonWriteOwner(
  docker: DockerRunner,
  image: string,
  hostUser: HostIdentity | undefined,
  options?: DockerExecOptions
): Promise<HostIdentity | undefined> {
  if (hostUser === undefined) return undefined;
  const temp = getArchonTempPath();
  await mkdir(temp, { recursive: true });
  const dir = await mkdtemp(join(temp, 'write-owner-'));
  try {
    await docker(
      [
        'run',
        '--rm',
        ...helperHardening('apply'),
        '--entrypoint',
        'touch',
        '-v',
        `${dir}:/probe`,
        image,
        '/probe/written',
      ],
      options
    );
    const { uid } = await lstat(join(dir, 'written'));
    return uid === hostUser.uid ? undefined : hostUser;
  } catch (err) {
    const detail = err instanceof IsolationFailure ? extractDockerError(err) : String(err);
    throw new Error(`Could not learn which user the Docker daemon writes files as: ${detail}`, {
      cause: err,
    });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

/**
 * Apply-mode records that mean the path was changed on the live root: the walk
 * prints them only after the write succeeds. Read by both the success count and
 * the partial-failure count so the two cannot disagree.
 */
const COMPLETED_TAGS: ReadonlySet<string> = new Set(['A', 'M', 'L', 'D']);

function pushCapped<T>(list: T[], entry: T): void {
  if (list.length < SUMMARY_ENTRY_CAP) list.push(entry);
}

// ---------------------------------------------------------------------------
// The walk script. Parameterized ($1=upperdir, $2=live root, mounted read-only for
// the summary and read-write for apply, $3=project root; $4 see the ownership
// step) and portable (no `stat -c` / `realpath -m`) so it runs in the runner image
// AND under bash in the unit tests. NUL-delimited, TAB-separated records. `set -f` disables
// globbing so adversarial filenames can't expand.
//
// Path splitting uses `${…}` parameter expansion, escaped as `\${…}` so TypeScript
// does not read it as a template interpolation. It replaced per-entry
// basename/dirname/cut forks (#2558) — and note the expansions are the SAFER form,
// not merely the cheaper one: `$(…)` strips trailing newlines, so a filename ending
// in one used to decode to a different name and act on the wrong file. Do not
// reintroduce command substitution here. The escaping is parser-enforced: an
// unescaped `${…}` in this template literal is a TypeScript syntax error.
// ---------------------------------------------------------------------------

/**
 * Classification + safety helpers for the one walk. The summary predicts apply
 * exactly (M1) because both modes run the same classification against the same
 * live root, and apply's own writes never change a later decision: it creates real
 * directories only where nothing existed, and the symlinks it plants and the paths
 * it deletes are leaves (an upper symlink or whiteout has no children for the walk
 * to reach later).
 */
const SHELL_HELPERS = `
set -uf
UP="$1"; ROOT="$2"; WS="$3"
TAB_CHAR="	"

# Reject a decoded whiteout name that could escape or wipe: empty, '.'/'..', or
# containing a slash (defensive — a real basename can't, but never trust it).
valid_name() {
  case "$1" in
    ''|.|..) return 1 ;;
    */*) return 1 ;;
    *) return 0 ;;
  esac
}

# Confinement: every parent component of ROOT/<rel> that already exists must be a
# REAL directory, never a symlink — blocks dest-symlink traversal — and never a
# file, which apply could not write under. Returns 0 (safe) or 1 (refuse).
# Portable (test -L), no realpath.
safe_parent() {
  _rel="$1"; _cur="$2"; _oldifs="$IFS"; IFS='/'
  case "$_rel" in
    */*) _parent="\${_rel%/*}" ;;
    *) _parent="" ;;
  esac
  for _seg in $_parent; do
    [ -z "$_seg" ] && continue
    case "$_seg" in .|..) IFS="$_oldifs"; return 1 ;; esac
    if [ -L "$_cur/$_seg" ] || { [ -e "$_cur/$_seg" ] && [ ! -d "$_cur/$_seg" ]; }; then
      IFS="$_oldifs"; return 1
    fi
    _cur="$_cur/$_seg"
  done
  IFS="$_oldifs"; return 0
}

# Records are TAB-separated and decoded POSITIONALLY (parseRecords), so a TAB in ANY
# variable-width field shifts every later one. Both such fields are attacker
# controlled and both must be checked:
#   name:   'a<TAB>b'                  -> ["L","a","b",target]
#   target: 'ok.ts<TAB>../../etc/pw'   -> ["L",name,"ok.ts","../../etc/pw"]
# In the second the consumer reads a benign target, so a symlink reaches the
# write-back review rendered as something it is not — the name-only check missed it.
# Refuse rather than emit an undecodable record, and render the TAB as '?' so the
# refusal itself decodes. Builtins only, no fork.
has_tab() {
  case "$1" in *"$TAB_CHAR"*) return 0 ;; *) return 1 ;; esac
}

# A char device is an overlay WHITEOUT iff its major,minor is 0,0. Parsed from
# 'ls -ln' (portable across GNU/BSD) rather than the GNU-only 'stat -c'.
is_whiteout_char() {
  _dm="$(ls -ln "$1" 2>/dev/null | awk 'NR==1{gsub(/,/,"",$5); print $5"_"$6}')"
  [ "$_dm" = "0_0" ]
}

# Does a symlink target escape the project root (WS)? Absolute targets are OK only
# under WS (the overlay mounts at the same absolute path); relative targets are OK
# only when they contain no '..' segment. Returns 0 = escapes, 1 = in-project.
symlink_escapes() {
  case "$1" in
    /*)
      case "$1/" in
        "$WS"/*) return 1 ;;
        *) return 0 ;;
      esac ;;
    *)
      case "/$1/" in
        */../*) return 0 ;;
        *) return 1 ;;
      esac ;;
  esac
}
`;

/** Which half of the one walk runs: `summary` only classifies, `apply` also writes. */
export type OverlayWalkMode = 'summary' | 'apply';

/**
 * The one overlay walk. Both modes classify every entry identically and print the
 * same records; `apply` additionally performs each write, and hands what it
 * created to the Archon user, before printing its record, so a partial stdout
 * lists only paths confirmed completed. Records:
 * `A`/`M` file added/modified (`A` also lists a created directory, ending in `/`),
 * `L` in-project symlink (`path`, `target`), `D` delete, `S` skipped (`path`,
 * `reason`). A directory that already exists prints nothing.
 */
export function buildWalkScript(mode: OverlayWalkMode, withFingerprints = false): string {
  return `${SHELL_HELPERS}
MODE='${mode}'
FINGERPRINT='${withFingerprints ? '1' : '0'}'
applying() { [ "$MODE" = apply ]; }
[ -d "$UP" ] || exit 0
cd "$UP"
# Apply hands what it creates to $4 ("uid:gid"), decided by the engine (see
# daemonWriteOwner); empty when the daemon already gives root's writes to the host user.
OWNER="\${4-}"
# -h: a symlink's own owner changes; the link is never followed.
own() {
  [ -z "$OWNER" ] || chown -h "$OWNER" "$ROOT/$1" || { printf 'ERR chown %s\\n' "$1" >&2; exit 3; }
}
# Fingerprints are hashed in ONE batched pass after the walk: a per-file hash in the
# loop forks three processes per file, which a large overlay cannot afford under the
# helper's timeout.
LIST="/tmp/archon-overlay-fingerprints.$$"
HASHED="/tmp/archon-overlay-fingerprints.$$.hashed"
# A list that cannot be created or appended to leaves the digest without its
# upper-content binding (or with a partial one), so either failure fails the walk.
if [ "$FINGERPRINT" = "1" ]; then : > "$LIST" || { printf 'ERR list\\n' >&2; exit 3; }; fi
find . -mindepth 1 -print0 2>/dev/null | while IFS= read -r -d '' p; do
  # Builtins, not sed/basename/dirname — see the note above SHELL_HELPERS in
  # overlay.ts for why (#2558). \${rel%/*} is NOT dirname: with no slash it
  # returns rel unchanged, so the no-slash case is branched explicitly.
  rel="\${p#./}"
  base="\${rel##*/}"
  case "$rel" in
    */*) dir="\${rel%/*}" ;;
    *) dir="" ;;
  esac
  if has_tab "$rel"; then
    printf 'S\\t%s\\tunsafe-record-name\\0' "\${rel//"$TAB_CHAR"/?}"
    continue
  fi

  # --- whiteout markers → deletion ---
  is_wh=0; whname=""
  case "$base" in
    .wh..wh..opq) printf 'S\\t%s\\topaque-dir-marker\\0' "$rel"; continue ;;
    .wh.*) is_wh=1; whname="\${base#.wh.}" ;;
  esac
  if [ "$is_wh" = "0" ] && [ -c "$UP/$rel" ]; then
    if is_whiteout_char "$UP/$rel"; then is_wh=1; whname="$base"; else printf 'S\\t%s\\tspecial-char-device\\0' "$rel"; continue; fi
  fi
  if [ "$is_wh" = "1" ]; then
    if ! valid_name "$whname"; then printf 'S\\t%s\\tunsafe-whiteout-name\\0' "$rel"; continue; fi
    if [ -n "$dir" ]; then trel="$dir/$whname"; else trel="$whname"; fi
    if ! safe_parent "$trel" "$ROOT"; then printf 'S\\t%s\\tescaping-delete\\0' "$trel"; continue; fi
    if applying; then rm -rf "$ROOT/$trel" || { printf 'ERR rm %s\\n' "$trel" >&2; exit 3; }; fi
    printf 'D\\t%s\\0' "$trel"
    continue
  fi

  # --- symlink (check BEFORE -d/-f: a symlink-to-dir must not be treated as a dir) ---
  if [ -L "$UP/$rel" ]; then
    ltarget="$(readlink "$UP/$rel")"
    if has_tab "$ltarget"; then
      printf 'S\\t%s\\tunsafe-record-target\\0' "\${rel//"$TAB_CHAR"/?}"
      continue
    fi
    if symlink_escapes "$ltarget"; then printf 'S\\t%s\\tescaping-symlink\\0' "$rel"; continue; fi
    if ! safe_parent "$rel" "$ROOT"; then printf 'S\\t%s\\tescaping-symlink-path\\0' "$rel"; continue; fi
    if applying; then
      mkdir -p "$ROOT/$dir" 2>/dev/null || true
      rm -rf "$ROOT/$rel" || { printf 'ERR rm %s\\n' "$rel" >&2; exit 3; }
      ln -s "$ltarget" "$ROOT/$rel" || { printf 'ERR ln %s\\n' "$rel" >&2; exit 3; }
      own "$rel"
    fi
    printf 'L\\t%s\\t%s\\0' "$rel" "$ltarget"
    continue
  fi
  if [ -d "$UP/$rel" ]; then
    if ! safe_parent "$rel" "$ROOT"; then printf 'S\\t%s\\tescaping-dir\\0' "$rel"; continue; fi
    # An existing directory needs nothing. A symlink to one is left too: safe_parent
    # refuses everything under it, in both modes.
    if [ -d "$ROOT/$rel" ]; then continue; fi
    # Any other live entry is never replaced by a directory: the live file is kept,
    # and safe_parent refuses everything under it, in both modes.
    if [ -e "$ROOT/$rel" ] || [ -L "$ROOT/$rel" ]; then
      printf 'S\\t%s\\tlive-path-not-directory\\0' "$rel"
      continue
    fi
    if applying; then
      mkdir "$ROOT/$rel" || { printf 'ERR mkdir %s\\n' "$rel" >&2; exit 3; }
      own "$rel"
    fi
    printf 'A\\t%s/\\0' "$rel"
    continue
  fi
  if [ -f "$UP/$rel" ]; then
    if ! safe_parent "$rel" "$ROOT"; then printf 'S\\t%s\\tescaping-file\\0' "$rel"; continue; fi
    # Decided before the write replaces it, so both modes report the same tag. -L
    # too: apply replaces a dangling symlink, which -e alone would call absent.
    if [ -e "$ROOT/$rel" ] || [ -L "$ROOT/$rel" ]; then existed=1; else existed=0; fi
    # Only a regular file's contents are fingerprinted; the D, A-dir and L records
    # already carry the path and target the digest needs.
    if [ "$FINGERPRINT" = "1" ]; then printf './%s\\0' "$rel" >> "$LIST" || { printf 'ERR list\\n' >&2; exit 3; }; fi
    if applying; then
      mkdir -p "$ROOT/$dir" 2>/dev/null || true
      rm -rf "$ROOT/$rel" || { printf 'ERR rm %s\\n' "$rel" >&2; exit 3; }
      cp "$UP/$rel" "$ROOT/$rel" || { printf 'ERR cp %s\\n' "$rel" >&2; exit 3; }
      # Strip before the chown: the helper still owns the file, so no FOWNER needed.
      chmod u-s,g-s,o-t "$ROOT/$rel" 2>/dev/null || true
      own "$rel"
    fi
    if [ "$existed" = 1 ]; then printf 'M\\t%s\\0' "$rel"; else printf 'A\\t%s\\0' "$rel"; fi
    continue
  fi
  printf 'S\\t%s\\tspecial-file\\0' "$rel"
done
# The walk runs in a subshell, so its own exit status is the pipeline's: keep it, or the
# fingerprint pass below would mask a failed apply.
WALK_STATUS=$?
[ "$WALK_STATUS" = "0" ] || exit "$WALK_STATUS"
if [ "$FINGERPRINT" = "1" ]; then
  if [ -s "$LIST" ]; then
    # ONE record for the whole upper, not one per file: per-file records overflow the
    # helper's 16 MiB stdout cap on a dependency-sized overlay, and the digest only has
    # to CHANGE when the upper does. Sorted first, so two walks of one frozen upper agree
    # whatever order readdir returned — reviewDigest used to sort the per-file records.
    sort -z -o "$LIST" "$LIST" || { printf 'ERR sort batch\\n' >&2; exit 3; }
    xargs -0 sha256sum --zero < "$LIST" > "$HASHED" || { printf 'ERR hash batch\\n' >&2; exit 3; }
    # $LIST is free again: the aggregate line over the per-file hash records lands there.
    sha256sum < "$HASHED" > "$LIST" || { printf 'ERR hash aggregate\\n' >&2; exit 3; }
    IFS= read -r agg < "$LIST" || { printf 'ERR read aggregate\\n' >&2; exit 3; }
    printf 'F\\t%s\\0' "\${agg%% *}"
  fi
  rm -f "$LIST" "$HASHED"
fi
`;
}
