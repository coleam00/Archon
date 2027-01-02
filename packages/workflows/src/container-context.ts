import { ISOLATION_ENV_ID_METADATA_KEY } from './schemas/run-metadata';
import type { ReleaseVerificationImages } from './deps';
import type { ExecutionContext } from '@archon/provider-contract';
import { isContainerRun, type WorkflowRun } from './schemas/workflow-run';

/**
 * Container run context shared by the executor and the DAG engine (Phase C).
 *
 * Lives in its own module so both `executor.ts` (which threads it in from the
 * caller) and `dag/container-gate.ts` (which drives suspend + the write-back gate)
 * can import it without an import cycle.
 */

/**
 * `fuse` needs only /dev/fuse; `native` grants CAP_SYS_ADMIN and permits the
 * read-only lower to be remounted read-write (see SECURITY.md).
 */
export const OVERLAY_MODES = ['fuse', 'native'] as const;
export type OverlayMode = (typeof OVERLAY_MODES)[number];

/**
 * Summary of the changes an overlay upper layer holds relative to the read-only
 * lower (the live project root). By overlayfs construction the upper layer IS the
 * diff, so this is a directory walk, not a tree comparison. File lists are capped
 * (see `truncated`); `totalCount` is the true total of added + modified + deleted +
 * symlinks. It lists exactly what apply will do, skips included: the summary and the
 * apply are one walk run in two modes.
 */
export interface OverlayChangeSummary {
  /**
   * Paths present in the upper but absent from the lower: new files, and new
   * directories written with a trailing `/`.
   */
  added: string[];
  /** Regular files present in both (the run overwrote an existing file). */
  modified: string[];
  /** Paths whited-out in the upper (the run deleted a lower file). */
  deleted: string[];
  /**
   * In-project symlinks apply will reproduce, shown as `path -> target`. A symlink
   * whose target escapes the project root is refused (a foothold /
   * secret-exfiltration vector) and appears in `skipped` instead.
   */
  symlinks: { path: string; target: string }[];
  /**
   * Entries the walk refused to reproduce and apply will skip: special files
   * (block/char/fifo/socket that aren't overlay whiteouts), escaping symlinks, unsafe
   * names, entries under a path that is a symlink or a file in the live root
   * (`escaping-file`/`-dir`/`-delete`/`-symlink-path`), and a directory where the
   * live root has something else (`live-path-not-directory`, the live entry is
   * kept). Surfaced so the summary never over-promises what apply does.
   */
  skipped: { path: string; reason: string }[];
  /** True when any list was capped — more changes exist than are listed. */
  truncated: boolean;
  /** True count of changed paths (added + modified + deleted + symlinks), pre-cap. */
  totalCount: number;
}

/**
 * Result of `finalize()` — whether the finished run needs a write-back approval
 * gate, plus the change summary to show the reviewer. `requiresApproval` is
 * true when the walk listed any change or any skip; only an overlay with neither
 * completes without a gate.
 */
export interface WriteBackFinalizeResult {
  requiresApproval: boolean;
  changeSummary?: OverlayChangeSummary;
  /**
   * What the live paths this diff touches looked like when the summary was made, as a
   * digest; only `finalizeForApproval` returns one. An approved apply must present the same
   * digest; a different one means the live folder changed while the wait was open, so
   * nothing may be written until a new summary is approved.
   */
  reviewDigest?: string;
}

/** An approved write-back whose live paths no longer match the reviewed state. */
export class WriteBackDriftError extends Error {
  constructor() {
    super(
      'The live folder changed after the write-back summary was approved, so nothing was applied. ' +
        'Review the current changes and answer the write-back wait again.'
    );
    this.name = 'WriteBackDriftError';
  }
}

/**
 * An apply that failed once its writable helper had started: the live root may already hold
 * part of the diff. An approved apply may neither retry it nor discard the overlay it came
 * from; `write_back: auto` gets the same error and re-applies on resume.
 */
export class WriteBackApplyUncertainError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = 'WriteBackApplyUncertainError';
  }
}

/**
 * Result of `applyChanges()` — what actually landed on the live root. Reported
 * in the completion message and the `writeback_applied` event. `warnings` carries
 * per-file issues (e.g. an opaque-directory replace overlay-native can't express)
 * without failing the whole apply.
 */
export interface WriteBackApplySummary {
  filesApplied: number;
  filesDeleted: number;
  warnings: string[];
}

/**
 * The container-backend methods the engine drives directly: the write-back gate, pause
 * economics and teardown when the run ends. A STRUCTURAL port: the container backend from
 * `@archon/isolation` implements exactly these (plus prepare/resumeEnv, which the CALLER
 * drives before handing the container to the engine), so the engine consumes them without
 * importing that package — mirroring the `ExecutionContext` contract split.
 */
export interface ContainerWriteBackBackend {
  /** `docker stop` on pause or failure; the upper volume persists for resume. */
  suspend(envId: string): Promise<void>;
  /**
   * Verify the environment owns the execution container, then prepare a repeatable
   * stop action without store I/O. A Docker timeout bounds each
   * of at most three calls and uses a one-second stop grace for locked source release.
   */
  prepareSuspend(
    envId: string,
    expectedContainerId: string,
    dockerTimeoutMs?: number
  ): Promise<() => Promise<void>>;
  /**
   * Inspect the overlay diff → whether a write-back gate is warranted + summary. Costs one
   * walk and no fingerprinting: what `write_back: auto` needs.
   */
  finalize(envId: string): Promise<WriteBackFinalizeResult>;
  /**
   * As `finalize`, also digesting the reviewed state an approval is bound to. What an
   * approval wait and a re-opened review need.
   */
  finalizeForApproval(envId: string): Promise<WriteBackFinalizeResult & { reviewDigest: string }>;
  /**
   * Apply the overlay diff to the live root (the ONE live-root write). With
   * `expectedReviewDigest`, the backend refuses with `WriteBackDriftError` before writing
   * if the live paths no longer match that reviewed state.
   */
  applyChanges(envId: string, expectedReviewDigest?: string): Promise<WriteBackApplySummary>;
  /** Discard the overlay diff (live root untouched). */
  discardChanges(envId: string): Promise<void>;
  /** Remove the container and its overlay volume; a no-op when they are already gone. */
  destroy(envId: string): Promise<void>;
}

/**
 * Container run context threaded from the caller (CLI/orchestrator) into the
 * engine. Present only for folder-project container runs; absent for host runs.
 * `envId` is the prepared `isolation_environments` row the write-back methods act
 * on. The caller records it on the run before handing the container over, so a later
 * resume (a separate process) can rediscover the container.
 */
export interface ContainerRunContext {
  envId: string;
  /** `approve` (default) pauses at the write-back wait; `auto` applies without pausing. */
  writeBack: 'approve' | 'auto';
  backend: ContainerWriteBackBackend & {
    /** Omission requires an explicitly bound host resource owner. */
    releaseVerificationImages?: ReleaseVerificationImages;
  };
  /**
   * Overlay mount mode in effect. `native` (CAP_SYS_ADMIN — the common fallback on
   * stock daemons) lets in-container root remount the read-only lower read-write, so
   * an adversarial agent could bypass the write-back gate. The engine emits a loud
   * run-start warning when this is `native` (H4; see SECURITY.md).
   */
  overlayMode?: OverlayMode;
}

/**
 * A container environment whose removal failed and that is still recorded active: what its
 * tracking row records (`readContainerTeardownFailure` in `@archon/isolation`), and what
 * attention lists as a `container_leaked` item.
 */
export interface ContainerTeardownFailure {
  envId: string;
  codebaseId: string;
  /** The run it was prepared for; null for an environment that recorded none. */
  runId: string | null;
  containerName: string | null;
  /** The last removal failure, as the backend reported it. */
  error: string;
  failedAt: string;
}

/** Synthetic node id owning the engine-raised write-back wait (there is no DAG node). */
export const WRITEBACK_GATE_NODE_ID = '__writeback__';

export type RunExecutionMode =
  | { kind: 'host'; execContext: Extract<ExecutionContext, { kind: 'host' }>; container?: never }
  | {
      kind: 'container';
      execContext: Extract<ExecutionContext, { kind: 'container' }>;
      container: ContainerRunContext;
    };

export function resolveRunExecutionMode(
  execContext: ExecutionContext = { kind: 'host' },
  container?: ContainerRunContext,
  recordedMetadata?: WorkflowRun['metadata']
): RunExecutionMode {
  if (execContext.kind === 'container') {
    if (!container) throw new Error('Container execution requires a container backend context');
    if (
      recordedMetadata &&
      (!isContainerRun({ metadata: recordedMetadata }) ||
        typeof recordedMetadata[ISOLATION_ENV_ID_METADATA_KEY] !== 'string' ||
        recordedMetadata[ISOLATION_ENV_ID_METADATA_KEY].length === 0 ||
        recordedMetadata[ISOLATION_ENV_ID_METADATA_KEY] !== container.envId)
    ) {
      throw new Error('Execution context does not match the recorded run isolation');
    }
    return { kind: 'container', execContext, container };
  }
  if (container || isContainerRun({ metadata: recordedMetadata })) {
    throw new Error('Container backend requires a container execution context');
  }
  return { kind: 'host', execContext };
}
