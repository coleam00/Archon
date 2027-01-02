/**
 * The attention queue items a run holds, derived from its row each time the queue is read:
 * the one item of a paused run, or one per stalled stream of a running run.
 */
import {
  getRunArtifactsDirForRoot,
  getRunLogPathForRoot,
  resolveRunStorageRoot,
} from '@archon/paths/archon-paths';
import { compareAge } from './attention-query';
import { spellWorkflowCommand, type WorkflowCommandSurface } from './deps';
import type { FanOutPosition, RunAttentionQueueItem } from './attention-queue';
import { projectRefForRun, type StoredProjectIdentity } from './project-ref';
import {
  attentionLabels,
  attentionRevision,
  pausedAttentionWait,
  pausedEventWait,
  pausedWait,
  readSourceRelease,
  SUBRUN_METADATA_KEYS,
  type QueuedRunAttention,
  type WorkflowItem,
  type WorkflowRun,
} from './schemas/workflow-run';
import { stalledStreams, type StalledAttention } from './stalled-streams';
import { runItemRef } from './schemas/run-item-ref';
import { limitFields } from './attention-queue-item';
import { unreadableAnswer } from './stuck-run';
import type { RunRecord } from './schemas/restart-from';
import type { LimitFailure } from './node-record-reader';

/**
 * The ref of the event wait a paused run sits at, as a pause's ref: its run and the wait's
 * occurrence. Undefined when the run sits at no event wait. It is built here and never
 * stored: every surface that shows the wait shows this, and `signal` resolves a ref by
 * comparing it to this.
 */
export function eventWaitRef(
  run: Pick<WorkflowRun, 'id' | 'status' | 'metadata'>
): string | undefined {
  const wait = pausedEventWait(run);
  // A wait an older version recorded without a pause identity has no ref: it takes only abandon.
  return wait?.pauseId === undefined ? undefined : runItemRef(run.id, wait.pauseId);
}

/** The command that signals the event wait `ref` names, as `surface` spells it. */
export function signalWaitCommand(surface: WorkflowCommandSurface, ref: string): string {
  return spellWorkflowCommand(surface, `signal --ref ${ref}`);
}

/** The run facts an item needs beyond the row, read by the host. */
export interface AttentionQueueItemSources {
  /** The run's codebase row; null when it has none. */
  codebase: StoredProjectIdentity | null;
  /** The branch of the run's checkout, from the host's isolation records. */
  branch: string | null;
  /** The item the run belongs to; null when it belongs to none. */
  item: WorkflowItem | null;
  /** The item has priority; false without an item. */
  priority: boolean;
  /** For a usage-limit wait, what its node's failure record names, when it names a provider. */
  limit?: LimitFailure;
  /** For an unreadable sub-run, its parent's record, when it was read (`readParentRecord`). */
  parent?: RunRecord;
}

/** The fan-out position a child run records at spawn, or null when it is not a fan-out child. */
export function fanOutPosition(
  run: Pick<WorkflowRun, 'parent_run_id' | 'metadata'>
): FanOutPosition | null {
  const nodeId = run.metadata[SUBRUN_METADATA_KEYS.parentNodeId];
  const index = run.metadata[SUBRUN_METADATA_KEYS.childIndex];
  return run.parent_run_id !== null &&
    typeof nodeId === 'string' &&
    typeof index === 'number' &&
    Number.isInteger(index) &&
    index >= 0
    ? { parentRunId: run.parent_run_id, nodeId, index }
    : null;
}

export function heldRun(run: WorkflowRun, sources: AttentionQueueItemSources) {
  const root = resolveRunStorageRoot(run, sources.codebase);
  return {
    id: run.id,
    workflow: run.workflow_name,
    parentRunId: run.parent_run_id,
    fanOut: fanOutPosition(run),
    context: {
      artifactsDir: root === null ? null : getRunArtifactsDirForRoot(root, run.id),
      transcript: root === null ? null : getRunLogPathForRoot(root, run.id),
      workingPath: run.working_path,
      branch: sources.branch,
    },
  };
}

/** One item per stalled stream of `run`, the stall raised first before the others. */
function stalledItems(
  run: WorkflowRun,
  attention: StalledAttention,
  sources: AttentionQueueItemSources
): RunAttentionQueueItem[] {
  const held = heldRun(run, sources);
  return stalledStreams(attention)
    .map(
      (stream): RunAttentionQueueItem => ({
        kind: 'stalled',
        ref: runItemRef(run.id, stream.streamId),
        project: projectRefForRun(run, sources.codebase),
        ...(sources.item === null ? {} : { item: sources.item }),
        priority: sources.priority,
        revision: 1,
        labels: {},
        pausedAt: stream.raisedAt,
        run: { ...held, node: stream.nodeId },
        provider: stream.provider,
        quietSince: stream.quietSince,
        calls: stream.calls.map(({ toolCallId, name, title, startedAt, lastProgressAt }) => ({
          toolCallId,
          name,
          ...(title === undefined ? {} : { title }),
          startedAt,
          lastProgressAt,
        })),
      })
    )
    .sort(compareAge);
}

/** Derive the queue items `run` holds, from its run-attention `attention`. */
export function toAttentionQueueItems(
  run: WorkflowRun,
  attention: QueuedRunAttention,
  sources: AttentionQueueItemSources
): RunAttentionQueueItem[] {
  return attention.kind === 'stalled_tool_calls'
    ? stalledItems(run, attention, sources)
    : [pausedRunItem(run, attention, sources)];
}

/** When the pause a paused run is in began, or null when its row records no time for it. */
function pausedSince(run: WorkflowRun): string | null {
  return readSourceRelease(run.metadata)?.releasedAt ?? pausedWait(run)?.waitingSince ?? null;
}

/** The one item a paused run holds. */
function pausedRunItem(
  run: WorkflowRun,
  attention: Exclude<QueuedRunAttention, StalledAttention>,
  sources: AttentionQueueItemSources
): RunAttentionQueueItem {
  const wait = attention.kind === 'attention' ? pausedAttentionWait(run) : undefined;
  const base = {
    project: projectRefForRun(run, sources.codebase),
    ...(sources.item === null ? {} : { item: sources.item }),
    priority: sources.priority,
    revision: wait === undefined ? 1 : attentionRevision(wait),
    labels: wait === undefined ? {} : attentionLabels(wait),
    pausedAt: pausedSince(run),
  };
  const held = heldRun(run, sources);
  switch (attention.kind) {
    case 'attention':
      return {
        kind: 'ask',
        ref: attention.ref,
        ...base,
        run: { ...held, node: attention.nodeId, occurrence: attention.occurrence },
        message: attention.message,
        form: attention.form,
        options: attention.options,
        ...(attention.other === true ? { other: true } : {}),
        ...(attention.recommendation !== undefined
          ? { recommendation: attention.recommendation }
          : {}),
        ...(attention.artifacts !== undefined ? { artifacts: attention.artifacts } : {}),
        ...(attention.deadline !== undefined ? { deadline: attention.deadline } : {}),
      };
    case 'usage_limit':
      return {
        kind: 'usage_limit',
        ref: runItemRef(run.id),
        ...base,
        run: { ...held, node: attention.nodeId },
        resetAt: attention.resumeAt,
        ...(sources.limit === undefined ? {} : limitFields(sources.limit)),
      };
    case 'unreadable':
      return {
        kind: 'unreadable',
        ref: runItemRef(run.id),
        ...base,
        run: held,
        reason: attention.reason,
        detail: attention.detail,
        ...unreadableAnswer(run, attention, sources.parent),
      };
  }
}
