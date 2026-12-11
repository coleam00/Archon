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
import { projectRefForRun } from './project-ref';
import { waitOccurrence } from './schemas/pause-occurrence';
import {
  attentionLabels,
  attentionRevision,
  pausedAttentionWait,
  pausedEventWait,
  pausedUsageLimitWait,
  SUBRUN_METADATA_KEYS,
  type QueuedRunAttention,
  type WorkflowItem,
  type WorkflowRun,
} from './schemas/workflow-run';
import { stalledStreams, type StalledAttention } from './stalled-streams';

const RUN_REF_SEPARATOR = ':';

/**
 * A run id is a UUID. Postgres also takes one without its hyphens, the form an old SQLite
 * default wrote, so both are a run id here.
 */
const RUN_ID = /^[0-9a-f]{8}-?[0-9a-f]{4}-?[0-9a-f]{4}-?[0-9a-f]{4}-?[0-9a-f]{12}$/i;

/**
 * The ref of an item a run holds: its run and, for an item that takes an answer, the
 * occurrence of its pause, so a ref to an earlier pause of the same run no longer matches.
 * A stalled run can hold several items, so each names its stream instead. `runIdOfRef`
 * reads the run back; nothing else builds or parses one.
 */
export function runItemRef(runId: string, part?: string): string {
  return part === undefined ? runId : `${runId}${RUN_REF_SEPARATOR}${part}`;
}

/**
 * The run a run item's ref names, or undefined when the ref is not a run's: an item no run
 * holds (`ask:`, `wait:`, ...) or a malformed ref. Nothing that is not a run id reaches a
 * run lookup, where a store keyed by UUID would fail on it.
 */
export function runIdOfRef(ref: string): string | undefined {
  const runId = ref.split(RUN_REF_SEPARATOR, 1)[0] ?? '';
  return RUN_ID.test(runId) ? runId : undefined;
}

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
  return wait === undefined ? undefined : runItemRef(run.id, waitOccurrence(wait));
}

/** The command that signals the event wait `ref` names, as `surface` spells it. */
export function signalWaitCommand(surface: WorkflowCommandSurface, ref: string): string {
  return spellWorkflowCommand(surface, `signal --ref ${ref}`);
}

/** The run facts an item needs beyond the row, read by the host. */
export interface AttentionQueueItemSources {
  /** The run's codebase row; null when it has none. */
  codebase: { id: string; kind?: string | null; name: string; default_cwd: string } | null;
  /** The branch of the run's checkout, from the host's isolation records. */
  branch: string | null;
  /** The item the run belongs to; null when it belongs to none. */
  item: WorkflowItem | null;
  /** The item has priority; false without an item. */
  priority: boolean;
  /** For a usage-limit wait, the provider its node's failure record names, when it names one. */
  limitProvider?: string;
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
    pausedAt: (wait ?? pausedUsageLimitWait(run))?.waitingSince ?? null,
  };
  const held = heldRun(run, sources);
  switch (attention.kind) {
    case 'attention':
      return {
        kind: 'attention',
        ref: runItemRef(run.id, attention.occurrence),
        ...base,
        run: { ...held, node: attention.nodeId, occurrence: attention.occurrence },
        message: attention.message,
        form: attention.form,
        options: attention.options,
        ...(attention.other === true ? { other: true } : {}),
        ...(attention.recommendation !== undefined
          ? { recommendation: attention.recommendation }
          : {}),
      };
    case 'awaiting_response':
      return {
        kind: 'awaiting_response',
        ref: runItemRef(run.id, attention.occurrence),
        ...base,
        run: { ...held, node: attention.respondTo.nodeId, occurrence: attention.occurrence },
        message: attention.message,
        decisions: attention.decisions,
      };
    case 'usage_limit':
      return {
        kind: 'usage_limit',
        ref: runItemRef(run.id),
        ...base,
        run: { ...held, node: attention.nodeId },
        resetAt: attention.resumeAt,
        provider: sources.limitProvider,
      };
    case 'unreadable':
      return {
        kind: 'unreadable',
        ref: runItemRef(run.id),
        ...base,
        run: held,
        reason: attention.reason,
        detail: attention.detail,
      };
  }
}
