/**
 * Artifact pointers (#2453) — the one reserved shape a workflow result may use to point
 * at a file instead of carrying it.
 *
 * A workflow that produces something large (a plan, a report, a diff) already writes it
 * under `$ARTIFACTS_DIR` and returns a small structured summary. Until now the file's
 * location was a naming convention: nothing tied the summary to the file, and nothing
 * checked that the location a result named was one the run could actually address.
 *
 * A pointer is an ordinary `JsonValue` carrying a reserved discriminator:
 *
 * ```json
 * { "type": "archon_artifact", "run_id": "01J…", "path": "plan.md" }
 * ```
 *
 * The rule is settled at the PRODUCER, against its OWN run, once: the node that emits the
 * value (an AI node, a loop iteration, a certified `bash:`/`script:` stdout) proves that
 * every pointer names this run and a regular file that exists, lexically, under this run's
 * artifacts directory. A pointer naming any other run is rejected — a result may only point
 * at its own run's artifacts today. The value then travels unchanged: a `workflow:` parent
 * and a fan-out aggregate relay the child's value without re-validating it, because the
 * child already certified it against the only run it can address.
 *
 * The READ side owns reachability and real-path checks by design: whether a reader may
 * see the named run, and whether the path still resolves inside that run's artifacts
 * directory once symlinks are followed, are decided when the file is read.
 * `GET /api/artifacts/:runId/<path>` and `archon workflow artifacts` read through
 * `@archon/paths/run-artifacts`, which does. A question that names files is a reader too:
 * its pause looks at each one by that same rule (`checkQuestionArtifacts`), so it never
 * shows a file those surfaces would refuse. Producer-time `realpath` would not be a
 * guarantee — the tree can change between the producing node and any read — so it is
 * deliberately not attempted there.
 *
 * The value stays a run id plus a RELATIVE path everywhere — in events, in APIs, and on a
 * resumed run. The engine never expands it into an absolute path and never loads the file.
 */
import { stat } from 'node:fs/promises';
import { join, normalize } from 'node:path';
import {
  createLogger,
  getRunArtifactsDirForRoot,
  isInsideArchonHome,
  isPathInside,
} from '@archon/paths';
import { resolveRunArtifact, type ResolvedRunArtifact } from '@archon/paths/run-artifacts';
import type { WorkflowRun } from './schemas';

import {
  ARTIFACT_POINTER_TYPE,
  artifactPathProblem,
  artifactPointerSchema,
  type ArtifactPointer,
  type QuestionArtifact,
} from './schemas/artifact-pointer';

export { ARTIFACT_POINTER_TYPE, artifactPointerSchema };
export type { ArtifactPointer } from './schemas/artifact-pointer';

/** What a pointer is checked against: the run that produced the value. */
export type ArtifactPointerRun = Pick<WorkflowRun, 'id' | 'output_root'>;

/** One tagged object found inside a value, with the JSON path that located it. */
interface TaggedCandidate {
  at: string;
  value: Record<string, unknown>;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Collect every object tagged with the reserved discriminator, at any depth. Cheap and
 * allocation-free for the overwhelmingly common case of a value with no pointers at all,
 * which is what lets every producer call this without paying for a disk read.
 */
function collectTagged(value: unknown, at: string, found: TaggedCandidate[]): void {
  if (Array.isArray(value)) {
    value.forEach((element, index) => {
      collectTagged(element, `${at}[${String(index)}]`, found);
    });
    return;
  }
  if (!isPlainObject(value)) return;
  if (value.type === ARTIFACT_POINTER_TYPE) {
    found.push({ at, value });
    // A pointer's own fields are strings; nothing nested to walk.
    return;
  }
  for (const [key, child] of Object.entries(value)) collectTagged(child, `${at}.${key}`, found);
}

/**
 * Why one pointer was rejected, phrased to complete a sentence beginning with the failing
 * node's identity: `Node 'plan': <reason>.`
 */
async function checkPointer(
  candidate: TaggedCandidate,
  currentRun: ArtifactPointerRun
): Promise<string | null> {
  const parsed = artifactPointerSchema.safeParse(candidate.value);
  if (!parsed.success) {
    const issues = parsed.error.issues
      .map(issue => `${issue.path.join('.') || '(root)'}: ${issue.message}`)
      .join('; ');
    return (
      `the value at ${candidate.at} is tagged '${ARTIFACT_POINTER_TYPE}' but is not a valid artifact pointer (${issues}). ` +
      `An artifact pointer is { "type": "${ARTIFACT_POINTER_TYPE}", "run_id": <this run's id>, "path": <path relative to this run's artifacts directory> }`
    );
  }
  const pointer = parsed.data;
  const where = `the artifact pointer at ${candidate.at} (run '${pointer.run_id}', path '${pointer.path}')`;

  const located = locatePointer(pointer, currentRun);
  return 'problem' in located
    ? `${where} ${located.problem}`
    : checkPointerFile(join(located.dir, pointer.path), where);
}

/**
 * The artifacts directory a pointer's path is read in, or why `currentRun` may not use the
 * pointer, phrased to follow the pointer's name. Decided without opening the file.
 */
function locatePointer(
  pointer: ArtifactPointer,
  currentRun: ArtifactPointerRun
): { dir: string } | { problem: string } {
  // Path shape first: it is decided by the value alone, so a malformed path is reported
  // the same way whichever run it names.
  const pathProblem = artifactPathProblem(pointer.path);
  if (pathProblem !== undefined) return { problem: pathProblem };

  if (pointer.run_id !== currentRun.id) {
    return {
      problem:
        "names another run — a result may only point at its own run's artifacts today " +
        `(this run is '${currentRun.id}')`,
    };
  }

  // The artifacts location comes from this run's own persisted `output_root`, so a renamed
  // codebase keeps resolving (#1192) and a run that never recorded one is simply
  // unaddressable — the same limit `$ADOPTED_RUN_DIR` has. The home check is the trust
  // rule every reader of a persisted root applies: the engine only ever writes an in-tree
  // value, so an out-of-tree one is a hand edit that must not steer a containment check.
  const outputRoot = currentRun.output_root;
  if (outputRoot === null || outputRoot.trim() === '') {
    return {
      problem:
        "cannot be addressed because this run's artifacts location was never recorded (output_root is null)",
    };
  }
  if (!isInsideArchonHome(outputRoot)) {
    return {
      problem:
        "cannot be addressed because this run's recorded artifacts location is outside the Archon home directory",
    };
  }

  const dir = normalize(getRunArtifactsDirForRoot(outputRoot, currentRun.id));
  return isPathInside(dir, normalize(join(dir, pointer.path)), { lexical: true })
    ? { dir }
    : { problem: OUTSIDE };
}

const OUTSIDE = "resolves outside this run's artifacts directory";

async function checkPointerFile(full: string, where: string): Promise<string | null> {
  // Existence only. Real-path resolution belongs to the read side; see the module comment.
  let stats: Awaited<ReturnType<typeof stat>>;
  try {
    stats = await stat(full);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ENOTDIR') {
      return `${where} refers to a file that does not exist under this run's artifacts directory`;
    }
    return `${where} could not be checked: ${(error as Error).message}`;
  }
  if (!stats.isFile()) {
    return `${where} does not refer to a regular file`;
  }
  // A pointer is evidence the producer offers for its result. An empty file carries
  // none, so it is refused here rather than by every consumer that would otherwise
  // have to re-check the one thing the contract already promised.
  if (stats.size === 0) {
    return `${where} refers to an empty file; a pointer must name evidence`;
  }
  return null;
}

/**
 * Validate every artifact pointer inside one logical value at the producing node,
 * immediately before that value is persisted and becomes readable downstream.
 *
 * Returns `null` when the value carries no pointer or every pointer is valid, and the
 * rejection reason otherwise. A reason, not a throw: the producers that call this each have
 * their own failure convention (a thrown contract error, a `failResult`, a `failLoopNode`),
 * and the message is written to complete `Node '<id>': <reason>.`
 */
export async function validateArtifactPointers(
  value: unknown,
  currentRun: ArtifactPointerRun
): Promise<string | null> {
  const found: TaggedCandidate[] = [];
  collectTagged(value, '$', found);
  for (const candidate of found) {
    const rejection = await checkPointer(candidate, currentRun);
    if (rejection !== null) return rejection;
  }
  return null;
}

/**
 * The files a question names, each with what the pause found when there is nothing to read,
 * or why the question cannot be asked: a pointer at another run, or a path that leads out of
 * this run's artifacts directory, links followed. Links are followed here because every
 * reader follows them and would refuse the file to the operator.
 */
export async function checkQuestionArtifacts(
  pointers: readonly ArtifactPointer[],
  currentRun: ArtifactPointerRun
): Promise<{ artifacts: QuestionArtifact[] } | { refusal: string }> {
  const artifacts: QuestionArtifact[] = [];
  for (const { type, run_id, path } of pointers) {
    const pointer = { type, run_id, path };
    const where = `the artifact '${path}' it names (run '${run_id}')`;
    const located = locatePointer(pointer, currentRun);
    if ('problem' in located) return { refusal: `${where} ${located.problem}` };
    const found = await resolveRunArtifact(located.dir, path);
    if (found.kind === 'outside') return { refusal: `${where} ${OUTSIDE}` };
    if (found.kind === 'unreadable')
      createLogger('workflow.artifact-pointer').warn(
        { err: found.error, workflowRunId: run_id, path },
        'question_artifact_unreadable'
      );
    const unavailable = unavailableFile(found);
    artifacts.push(unavailable === undefined ? pointer : { ...pointer, unavailable });
  }
  return { artifacts };
}

function unavailableFile(
  found: Exclude<ResolvedRunArtifact, { kind: 'outside' }>
): QuestionArtifact['unavailable'] {
  switch (found.kind) {
    case 'file':
      return found.size === 0 ? 'empty' : undefined;
    case 'missing':
      return 'missing';
    case 'directory':
    case 'unreadable':
      return 'unreadable';
  }
}
