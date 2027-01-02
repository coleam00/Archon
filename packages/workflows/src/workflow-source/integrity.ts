import { stat } from 'fs/promises';
import { sep } from 'path';
import { RunPreflightRefusedError } from '../run-preflight-refusal';
import { CLI_WORKFLOW_SURFACE, spellRunCommand } from '../deps';
import { findWorkflowLoadError, type WorkflowLoadError } from '../schemas/workflow';
import type { WorkflowRun } from '../schemas/workflow-run';

/**
 * A capture whose bytes could not be trusted.
 *
 * Distinct from an ordinary Error so callers can fail a run closed on it rather than
 * treat it as one more reason to fall back to live source. Falling back is precisely what
 * the capture exists to prevent.
 */
export class WorkflowSourceIntegrityError extends Error {
  constructor(
    message: string,
    readonly path?: string,
    options?: ErrorOptions
  ) {
    super(message, options);
    this.name = 'WorkflowSourceIntegrityError';
  }
}

/**
 * A keyed run's store entry, or its `runs/<id>` link to that entry, is missing. The link is
 * the run's one reference to its entry and is never recreated, so in the Archon home that stored
 * it this does not clear: the run fails with stop reason `source_unavailable`. Another home only
 * never had it, so a path that would fail the run asks `locateRunSource` first.
 */
export class WorkflowSourceGoneError extends WorkflowSourceIntegrityError {
  constructor(
    message: string,
    /** The missing entry or link. */
    readonly path: string,
    /** The run's source path: its link to the entry. */
    readonly root: string
  ) {
    super(message, path);
    this.name = 'WorkflowSourceGoneError';
  }
}

/**
 * The workflow a run started from is intact, and this version refuses to load it: its YAML uses
 * a form that was removed since. Not an integrity fault, and it does not clear by itself, so the
 * run is refused with what an operator can do, its launch as well as a resume. `problem` is the cause alone, for a reader of a
 * run that already ended.
 */
export class CapturedWorkflowLoadError extends RunPreflightRefusedError {
  constructor(
    readonly runId: string,
    readonly problem: string
  ) {
    super(
      `${problem}\nAbandon the run (on the CLI: \`${spellRunCommand(CLI_WORKFLOW_SURFACE, 'abandon', runId)}\`), ` +
        'change the workflow, and start it again.'
    );
    this.name = 'CapturedWorkflowLoadError';
  }
}

/** Throws `CapturedWorkflowLoadError` when discovery over the run's capture refused its workflow. */
export function assertCapturedWorkflowLoads(
  run: Pick<WorkflowRun, 'id' | 'workflow_name'>,
  errors: readonly WorkflowLoadError[]
): void {
  const loadError = findWorkflowLoadError(errors, run.workflow_name);
  if (loadError === undefined) return;
  throw new CapturedWorkflowLoadError(
    run.id,
    `Run ${run.id} of '${run.workflow_name}' started from a workflow file that this version of Archon no longer loads: ${loadError.error.trimEnd()}`
  );
}

export class WorkflowSourceUnavailableError extends WorkflowSourceIntegrityError {
  constructor(
    readonly path: string,
    cause: unknown
  ) {
    super(
      `Workflow source at ${path} cannot be read: ${cause instanceof Error ? cause.message : String(cause)}`,
      path
    );
    this.name = 'WorkflowSourceUnavailableError';
    this.cause = cause;
  }
}

export function sourceReadError(path: string, error: unknown): unknown {
  const code = error instanceof Error && 'code' in error ? error.code : undefined;
  switch (code) {
    case 'ENOENT':
    case 'ENOTDIR':
    case 'EISDIR':
    case 'EACCES':
    case 'EPERM':
    case 'ELOOP':
      return new WorkflowSourceUnavailableError(path, error);
    default:
      return error;
  }
}

/**
 * True when `error` means this host failed to read the source, as opposed to source that
 * was read and found wrong (a digest mismatch, a replaced capture, an unparseable
 * manifest) or a script absent from it. Typed only: `WorkflowSourceUnavailableError`, or a
 * Node system error (string `code` and `syscall`) on the error or its `cause` chain.
 * Invalid file/directory shapes are recoverable only where the inventory proves the
 * expected file or directory belonged.
 *
 * A per-run capture missing from this host (`ENOENT`) counts: such captures live on the host
 * that made them, so another host may still read it. If it never returns, the continuation
 * host's pre-admission check refuses the run and warns after repeated refusals. A keyed run
 * whose store entry or link is gone ({@link WorkflowSourceGoneError}) does not count:
 * `locateRunSource` says whether it fails.
 */
export function isSourceReadFailure(error: unknown, verifiedFiles?: ReadonlySet<string>): boolean {
  if (error instanceof WorkflowSourceUnavailableError) return true;
  if (error instanceof WorkflowSourceIntegrityError) return false;
  for (let current: unknown = error; current instanceof Error; current = current.cause) {
    if (isSystemError(current)) return isSystemReadFailure(current, verifiedFiles);
  }
  return false;
}

function isSystemReadFailure(
  error: Error & { code: string; syscall: string; path?: unknown },
  verifiedFiles: ReadonlySet<string> | undefined
): boolean {
  if (error.code === 'EISDIR') {
    return typeof error.path === 'string' && verifiedFiles?.has(error.path) === true;
  }
  if (error.code === 'ENOTDIR') {
    const readingDirectory = error.syscall === 'scandir' || error.syscall === 'readdir';
    return (
      typeof error.path === 'string' &&
      ((!readingDirectory && verifiedFiles?.has(error.path) === true) ||
        hasVerifiedFileBelow(verifiedFiles, error.path))
    );
  }
  return true;
}

function hasVerifiedFileBelow(
  verifiedFiles: ReadonlySet<string> | undefined,
  path: string
): boolean {
  return (
    verifiedFiles !== undefined && [...verifiedFiles].some(file => file.startsWith(path + sep))
  );
}

/** Discovery may omit vanished entries without a syscall error; the verified inventory cannot. */
export async function assertCapturedFilesPresent(
  verifiedFiles: ReadonlySet<string> | undefined
): Promise<void> {
  if (!verifiedFiles) return;
  await Promise.all(
    [...verifiedFiles].map(async path => {
      const info = await stat(path);
      if (!info.isFile()) {
        throw new WorkflowSourceUnavailableError(
          path,
          new Error('Verified source file is no longer a file')
        );
      }
    })
  );
}

/** Missing live paths are optional; a path containing verified captured files is not. */
export function capturedSourceReadGuard(
  verifiedFiles: ReadonlySet<string> | undefined
): (path: string, error: unknown) => void {
  return (path, error) => {
    if (verifiedFiles?.has(path) || hasVerifiedFileBelow(verifiedFiles, path)) {
      throw error;
    }
  };
}

/** A Node or Bun system call failure, such as `readdir` failing with `EACCES`. */
export function isSystemError(
  error: unknown
): error is Error & { code: string; syscall: string; path?: unknown } {
  return (
    error instanceof Error &&
    typeof (error as { code?: unknown }).code === 'string' &&
    typeof (error as { syscall?: unknown }).syscall === 'string'
  );
}
