import type { ArchonBuild } from '@archon/git/archon-build';
import { archonBuildsPatch } from './schemas/archon-builds';
import type { WorkflowRun } from './schemas/workflow-run';
import { isTerminalRunStatus } from './schemas/workflow-run';
import { PAUSE_CAUSE_METADATA_KEY } from './schemas/pause-cause';
import { CHANGE_SIZE_METADATA_KEY, type ChangeSize } from './schemas/change-size';
import { runFailedMetadata } from './schemas/item-role';
import { RUN_STOP_REASON_METADATA_KEY } from './schemas/run-metadata';
import {
  BASE_CHANGED_METADATA_KEY,
  runStopReasonSchema,
  type RunExitReason,
  type RunStopReason,
  type RunStopSignal,
} from './schemas/run-terminal-reason';
import type { SourceReceiptAcceptance } from './schemas/resource-start';
import type { NodeFailureKind } from './schemas/node-execution';
import {
  DETACHED_LAUNCH_METADATA_KEY,
  claimedFailureStatuses,
  executionClaim,
  WorkflowRunStateError,
  type RunEndUsage,
} from './store';

export interface WorkflowRunFailureOptions {
  /** Restrict failure to a pending run; mismatches do not write. */
  pendingOnly?: true;
  exitReason?: RunExitReason;
  signal?: RunStopSignal;
  /** Run start refused the run in preflight (`RunPreflightRefusedError`). Recorded with `exitReason`. */
  preflightRefusal?: boolean;
  /** That refusal was for a base that changed while the start waited. Recorded on the run row. */
  baseChanged?: boolean;
  /** Restrict failure to the matching detached launch while pending; mismatches do not write. */
  pendingLaunchToken?: string;
  /** Restrict failure to this running claim; null matches the initial execution. Mismatches do not write. */
  expectedExecutionClaim?: string | null;
  /**
   * With `expectedExecutionClaim`, also fail a `paused` row that still carries that claim.
   * Every claim mints a new one and no pause changes it, so such a row was paused by the
   * same pass and nobody has claimed it since.
   */
  pausedUnderClaim?: true;
  /** The item run's change size at the clean commit its checkout ended on (#6261). */
  changeSize?: ChangeSize | null;
  /** What the run has spent, stored with a won failure (`runEndUsageWrite`). */
  usage?: RunEndUsage;
  /**
   * The starts this failure causes (run-failed bindings), accepted in the same transaction and
   * only when this call wins, as `completeWorkflowRun` accepts its `startReceipts`. A store
   * without items refuses a non-empty list.
   */
  startReceipts?: readonly SourceReceiptAcceptance[];
}

/** What `IWorkflowStore.failWorkflowRun` answers. */
export interface WorkflowRunFailure {
  failed: boolean;
  /**
   * When this call failed the run: the recorded kind of the node it failed at, from the
   * terminal record written in the same transaction. Absent when no node failure caused it.
   */
  failureKind?: NodeFailureKind;
  /** When this call failed the run: the `startReceipts` it wrote, not those that replayed. */
  startReceipts?: SourceReceiptAcceptance[];
}

/** The stop reason a failure records on the run row; undefined when it names no `exitReason`. */
export function failureStopReason(options?: WorkflowRunFailureOptions): RunStopReason | undefined {
  if (options?.exitReason === undefined) return undefined;
  return {
    reason: options.exitReason,
    ...(options.signal !== undefined ? { signal: options.signal } : {}),
    ...(options.preflightRefusal ? { preflight_refusal: true as const } : {}),
  };
}

/** What a failure records on the run row about why it failed, in the write that fails the run. */
export function failureReasonMetadata(options?: WorkflowRunFailureOptions): {
  [RUN_STOP_REASON_METADATA_KEY]?: RunStopReason;
  [BASE_CHANGED_METADATA_KEY]?: true;
} {
  const stopReason = failureStopReason(options);
  return {
    ...(stopReason !== undefined ? { [RUN_STOP_REASON_METADATA_KEY]: stopReason } : {}),
    ...(options?.baseChanged ? { [BASE_CHANGED_METADATA_KEY]: true as const } : {}),
  };
}

/**
 * The Archon that fails a run nobody claimed, which no claim will record. `run` is the run as the
 * failure found it: a claimed one already names the Archon that ran it.
 */
export function unclaimedFailureMetadata(
  run: Pick<WorkflowRun, 'status'>,
  build: ArchonBuild
): ReturnType<typeof archonBuildsPatch> {
  return run.status === 'pending' ? archonBuildsPatch({}, build, 'start') : {};
}

/** The data of a failure's `workflow_failed` event. `eventStopReason` reads it back. */
export function failureEventData(
  error: string,
  options?: WorkflowRunFailureOptions
): Record<string, unknown> {
  const stop = failureStopReason(options);
  return {
    error,
    ...(stop !== undefined ? { exit_reason: stop.reason } : {}),
    ...(stop?.preflight_refusal ? { preflight_refusal: true } : {}),
  };
}

/** The stop reason a `workflow_failed` event recorded, without the signal, which only the row holds. */
export function eventStopReason(data: Record<string, unknown>): RunStopReason | undefined {
  const parsed = runStopReasonSchema.safeParse({
    reason: data.exit_reason,
    preflight_refusal: data.preflight_refusal,
  });
  return parsed.success ? parsed.data : undefined;
}

export function prepareWorkflowRunFailure(
  id: string,
  current: WorkflowRun | undefined,
  build: ArchonBuild,
  error: string,
  options?: WorkflowRunFailureOptions
): WorkflowRun | null {
  if (options?.pendingOnly && current?.status !== 'pending') return null;
  if (
    options?.pendingLaunchToken !== undefined &&
    (current?.status !== 'pending' ||
      current.metadata[DETACHED_LAUNCH_METADATA_KEY] !== options.pendingLaunchToken)
  )
    return null;
  const claimed = claimedFailureStatuses(options);
  if (
    options?.expectedExecutionClaim !== undefined &&
    (current === undefined ||
      !claimed.includes(current.status) ||
      executionClaim(current.metadata) !== options.expectedExecutionClaim)
  )
    return null;
  if (!current) throw new WorkflowRunStateError(id, `Run missing: ${id}`);
  const run = structuredClone(current);
  if (isTerminalRunStatus(run.status)) return null;
  if (run.status !== 'pending' && !claimed.includes(run.status))
    throw new WorkflowRunStateError(id, 'Run not in pending/running state');
  run.status = 'failed';
  delete run.metadata.scheduled_resume;
  delete run.metadata.stop_reason;
  delete run.metadata[PAUSE_CAUSE_METADATA_KEY];
  // Replaces any size an earlier pass left; undefined drops the key when the run is written.
  run.metadata[CHANGE_SIZE_METADATA_KEY] = options?.changeSize;
  run.metadata.error = error;
  Object.assign(
    run.metadata,
    runFailedMetadata(run),
    failureReasonMetadata(options),
    unclaimedFailureMetadata(current, build)
  );
  return run;
}
