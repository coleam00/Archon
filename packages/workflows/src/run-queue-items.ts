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
import type { FanOutPosition, RunAttentionQueueItem } from './attention-queue';
import { projectRefForRun } from './project-ref';
import {
  attentionLabels,
  attentionRevision,
  pausedAttentionWait,
  pausedUsageLimitWait,
  SUBRUN_METADATA_KEYS,
  type QueuedRunAttention,
  type WorkflowItem,
  type WorkflowRun,
} from './schemas/workflow-run';

const RUN_REF_SEPARATOR = ':';

/**
 * The ref of an item a run holds: its run and, for an item that takes an answer, the
 * occurrence of its pause, so a ref to an earlier pause of the same run no longer matches.
 * A stalled run can hold several items, so each names its stream instead. `runIdOfRef`
 * reads the run back; nothing else builds or parses one.
 */
export function runItemRef(runId: string, part?: string): string {
  return part === undefined ? runId : `${runId}${RUN_REF_SEPARATOR}${part}`;
}

export function runIdOfRef(ref: string): string {
  return ref.split(RUN_REF_SEPARATOR, 1)[0] ?? '';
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

type StalledAttention = Extract<QueuedRunAttention, { kind: 'stalled_tool_calls' }>;

/** One item per stalled stream of `run`, the stall raised first before the others. */
function stalledItems(
  run: WorkflowRun,
  attention: StalledAttention,
  sources: AttentionQueueItemSources
): RunAttentionQueueItem[] {
  const held = heldRun(run, sources);
  type Call = StalledAttention['calls'][number];
  const streams = new Map<string, [Call, ...Call[]]>();
  for (const call of attention.calls) {
    const calls = streams.get(call.streamId);
    if (calls === undefined) streams.set(call.streamId, [call]);
    else calls.push(call);
  }
  const items: RunAttentionQueueItem[] = [];
  for (const [streamId, calls] of streams) {
    const [first] = calls;
    items.push({
      kind: 'stalled',
      ref: runItemRef(run.id, streamId),
      project: projectRefForRun(run, sources.codebase),
      ...(sources.item === null ? {} : { item: sources.item }),
      priority: sources.priority,
      revision: 1,
      labels: {},
      pausedAt: calls.map(call => call.raisedAt).reduce(earlier),
      run: { ...held, node: first.nodeId },
      provider: first.provider,
      quietSince: calls.map(call => call.lastProgressAt).reduce(later),
      calls: calls.map(({ toolCallId, name, title, startedAt, lastProgressAt }) => ({
        toolCallId,
        name,
        ...(title === undefined ? {} : { title }),
        startedAt,
        lastProgressAt,
      })),
    });
  }
  return items.sort(compareAge);
}

const earlier = (a: string, b: string): string => (Date.parse(b) < Date.parse(a) ? b : a);
const later = (a: string, b: string): string => (Date.parse(b) > Date.parse(a) ? b : a);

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
