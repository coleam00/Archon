import type { IWorkflowPlatform } from './deps';
import type { ExecuteWorkflowOptions } from './executor';
import type { ResumeClaimCursor, WorkflowEventCursor } from './store';
import type { RerunRequest } from './schemas/run-rerun';
import type { WorkflowEventRow } from './schemas/workflow-event';
import type { ResolvedWorkflow, WorkflowRun, WorkflowExecutionResult } from './schemas';
import type { AttentionLabels } from './schemas/wait-node';
import type { AttentionQueueScope } from './attention-query';
import type { AttentionStreamLine } from './attention-watch';

/** Publication relinquishes execution ownership even if subsequent work rejects. */
export class WorkflowExecutionHandoffError extends Error {
  constructor(
    readonly workflowRunId: string,
    cause: unknown
  ) {
    super(cause instanceof Error ? cause.message : String(cause), { cause });
    this.name = 'WorkflowExecutionHandoffError';
  }
}

// These lists own both the public input exclusions and their runtime validation.
export const FRESH_RUN_FORBIDDEN_OPTIONS = [
  'priorCompletedNodes',
  'priorFailedNodes',
  'resumeCause',
  'claimedByHand',
  'priorUsage',
  'priorNodeSessions',
] as const satisfies readonly (keyof ExecuteWorkflowOptions)[];

export const RESUME_FORBIDDEN_OPTIONS = [
  ...FRESH_RUN_FORBIDDEN_OPTIONS,
  'preCreatedRun',
  'runConfig',
  'preparedAiConfiguration',
  'modelOverrideLayer',
  'inputs',
  'preparedSource',
  'capturedSourceOwner',
  'adoptedFromRunId',
  'item',
  'continuationMode',
  'cutFromCommit',
  'creationWarnings',
  'parseWarnings',
] as const satisfies readonly (keyof ExecuteWorkflowOptions)[];

type WithoutOptions<Key extends keyof ExecuteWorkflowOptions> = Omit<ExecuteWorkflowOptions, Key> &
  Partial<Record<Key, never>>;

export type WorkflowSubmitOptions = WithoutOptions<(typeof FRESH_RUN_FORBIDDEN_OPTIONS)[number]>;
export type WorkflowResumeOptions = WithoutOptions<(typeof RESUME_FORBIDDEN_OPTIONS)[number]>;

interface WorkflowEngineCallBase {
  platform: IWorkflowPlatform;
  conversationId: string;
  cwd: string;
  userMessage: string;
  origin?: import('./schemas/workflow-run').WorkflowRunOrigin;
}

export interface WorkflowEngineSubmitInput extends WorkflowEngineCallBase {
  workflow: ResolvedWorkflow;
  /** A pre-created row must still be pending; replay state belongs to resume. */
  options?: WorkflowSubmitOptions;
}

/**
 * `cwd` is the checkout the run recorded; any other directory is refused. A run that recorded
 * none, because it failed before it started, takes `cwd` as its checkout: the resume records
 * it, or throws `ResumeCheckoutHeldError` and leaves the run as it was while another run holds it.
 */
export interface WorkflowResumeInput extends WorkflowEngineCallBase {
  run: WorkflowRun;
  /** Used only for runs created before frozen workflow-source captures existed. */
  legacyWorkflow?: ResolvedWorkflow;
  /**
   * The continuation occurrence a host claims, or the `ownerless` cursor of a running run
   * `resumeWorkflow` checked (`checkedResumeCursor`), carrying the live-owner lease the
   * caller opened for it (`leasedResumeCursor`).
   */
  cursor?: ResumeClaimCursor;
  /**
   * Finished steps an operator asks to do again, with everything that depends on them. Refused
   * with `RerunRefusedError` before the run is claimed when that would not repeat the work.
   */
  rerun?: RerunRequest;
  options?: WorkflowResumeOptions;
  /**
   * Runs after committed admission; rejection fails the admitted run.
   * Returns the full execution context, replacing the caller's options. Its cwd must be the
   * admitted run's `working_path`: admission decided that one, and a resume never moves a run.
   * The returned options and isolation context are validated before execution.
   */
  prepareExecution?: (run: WorkflowRun) => Promise<{
    cwd: string;
    options?: WorkflowResumeOptions;
  }>;
}

export interface WorkflowResumeAdmission {
  runId: string;
  /** Settles this execution segment, which may pause rather than finish the run. */
  settled: Promise<WorkflowExecutionResult>;
}

/** One committed event of the subscribed run tree. Resubscribing `after` its cursor continues the feed. */
export interface WorkflowRunDelivery {
  cursor: WorkflowEventCursor;
  event: WorkflowEventRow;
}

export interface WorkflowRunSubscriptionOptions {
  /** Start after this cursor instead of at the current head. */
  after?: WorkflowEventCursor;
  pollIntervalMs?: number;
}

export interface WorkflowRunSubscription {
  /** Drains to the head once more, then stops. Rejects if that final read fails. Idempotent. */
  close(): Promise<void>;
}

/**
 * A host's early wake for new events in the feed, whatever run they belong to. Resolves
 * to an unsubscribe, or null when the host has no notifications; polling still runs. A
 * subscription closes only once its unsubscribe has resolved.
 */
export type WorkflowEventDoorbell = (
  onEvent: () => void
) => Promise<(() => void | Promise<void>) | null>;

export interface AttentionWatchOptions {
  /** Replay from this cursor, after the snapshot, instead of starting at the head. */
  after?: WorkflowEventCursor;
  scope: AttentionQueueScope;
  /** Exact label matches for `attention` and `resolved` lines; every one must hold. */
  labels?: Readonly<AttentionLabels>;
  pollIntervalMs?: number;
}

export interface AttentionWatch {
  /** Stops the watch and waits for lines in flight. Idempotent. */
  close(): Promise<void>;
}

/** Hosts supply execution context; the implementation owns its dependencies. */
export interface IWorkflowEngine {
  submit(input: WorkflowEngineSubmitInput): Promise<WorkflowExecutionResult>;
  /** Claims and starts a continuation before returning acceptance. */
  resume(input: WorkflowResumeInput): Promise<WorkflowResumeAdmission>;
  /**
   * Deliver every committed event of `runId` and of its descendant runs, in commit order,
   * one at a time; a throwing listener is logged and delivery continues. Resolves once the
   * starting cursor is fixed. Observes only: a delivered event can later be retracted by
   * recovery, so run reads remain the state of record.
   */
  subscribe(
    runId: string,
    listener: (delivery: WorkflowRunDelivery) => void,
    options?: WorkflowRunSubscriptionOptions
  ): Promise<WorkflowRunSubscription>;
  /**
   * Stream the attention queue across every run in scope, including runs started later:
   * the open items and identifier-free `degraded` warnings for snapshot items that cannot be read or projected,
   * then `ready`, then follow committed changes. Repeated
   * projection failures send identifier-free `degraded` lines at the last handled cursor.
   * Unreadable deliveries may be omitted after an independent fresh projection succeeds;
   * outages affecting all projections retain the cursor and retry. Reconnect after repair
   * for a fresh open set, or replay from before the gap for history. Later bookmarks do
   * not restore coverage. A watch that completes no read for a while, whether reads fail or
   * hang, sends one `degraded` line with reason `not_reading`, also before `ready`, and one
   * `reading` line once it has caught up; nothing is lost in between. Readable delivery is at
   * least once and one line at a time; the listener's promise is awaited before the next line.
   * Observes only: no run state is written. Startup resolves after the listener accepts the snapshot and `ready`;
   * an initial listener failure rejects with its cause before background watches start. Rejects with
   * `WorkflowEventCursorError`, before any line, when `after` cannot be read; a tail that
   * later cannot read its own cursor sends an `error` line and stops.
   */
  watchAttention(
    listener: (line: AttentionStreamLine) => void | Promise<void>,
    options: AttentionWatchOptions
  ): Promise<AttentionWatch>;
}
