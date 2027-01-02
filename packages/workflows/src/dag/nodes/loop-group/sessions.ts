/**
 * How a loop group takes part in named-resume lineage (#6470): the lineage its body is
 * entered with, the sessions a body may fork, and the sessions a completed group exports.
 * The rules themselves live in `../../resume-lineage`; this module applies them to a run.
 */
import type { ReadExecutionEvent } from '../../../node-record-reader';
import {
  isLoopGroupNode,
  isNodeContextResume,
  loopSessionNode,
  type DagNode,
  type LoopGroupNode,
  type SessionCursor,
} from '../../../schemas';
import { getLog } from '../../log';
import type { BodyRounds, LoopGroupResume, LoopGroupRun } from './loop-group-state';
import { findInterruptedIteration } from './previous-iteration';
import { forkableHandle, sessionCheckpoint, type RunLayersContext } from '../../run-context';
import {
  clearGroupExports,
  exportableSources,
  exportCheckpointKey,
  groupExports,
  isExportedSessionKey,
  lineageAt,
  ownsBodySessionCursor,
  resolveResumeLineage,
  sourcesResumedWithin,
  type ResumeLineage,
} from '../../resume-lineage';

/** The session fields of a body iteration's context, from its enclosing one. */
export function bodySessionContext(
  ctx: RunLayersContext,
  group: LoopGroupNode,
  resume: Pick<LoopGroupResume, 'bodySessionCursors' | 'bodySessionCursorAncestry'>
): Pick<
  RunLayersContext,
  | 'nodeSessionHandles'
  | 'forkableSessionNodeIds'
  | 'resumeEntryLineages'
  | 'bodySessionCursors'
  | 'bodySessionCursorAncestry'
> {
  return {
    nodeSessionHandles: bodySessionHandles(ctx),
    forkableSessionNodeIds: ctx.forkableSessionNodeIds,
    resumeEntryLineages: groupEntryLineages(ctx, group),
    bodySessionCursors: resume.bodySessionCursors,
    bodySessionCursorAncestry: resume.bodySessionCursorAncestry,
  };
}

/**
 * For each source a node inside the group resumes, the lineage the group itself is reached
 * with in the enclosing scope: a body owner's first turn continues it.
 */
function groupEntryLineages(
  ctx: RunLayersContext,
  group: LoopGroupNode
): Map<string, ResumeLineage> {
  const lineages = new Map<string, ResumeLineage>();
  for (const sourceId of sourcesResumedWithin(group)) {
    lineages.set(
      sourceId,
      lineageAt(
        ctx.layers.flat(),
        group.id,
        sourceId,
        key => forkableHandle(ctx, key) !== undefined,
        ctx.resumeEntryLineages?.get(sourceId)
      )
    );
  }
  return lineages;
}

/**
 * The sessions a body may fork: everything its enclosing scope may, the enclosing body's
 * group exports included, so a nested body can continue a sibling group's export.
 */
function bodySessionHandles(ctx: RunLayersContext): Map<string, SessionCursor> {
  const handles = new Map(ctx.nodeSessionHandles);
  for (const [key, cursor] of ctx.bodySessionCursors ?? []) {
    if (isExportedSessionKey(key)) handles.set(key, cursor);
  }
  return handles;
}

/**
 * A completed group counts as a resumer for the nodes after it: for each outside source it
 * publishes the session `groupExports` resolves from what its owners forked, and replaces
 * whatever an earlier invocation of the group exported, so an invocation that exports
 * nothing for a source leaves nothing behind. At top level the export becomes a handle and
 * a checkpoint row keyed by this invocation (`exportCheckpointKey`), which run resume
 * restores only for the invocation whose completion it restores. Inside an
 * enclosing body it is a handle of the current iteration, and for a source outside that
 * body it also joins the body's owner cursors, which every pause of the enclosing group
 * persists, so it survives an approval there. A failed or suspended group exports nothing.
 * Returns the branches the exports gave up, and for a nested group that can export a session
 * what it added to the enclosing body's owner cursors. The group's record keeps the latter, so
 * a failure resume can put it back ({@link ownerCursorsFromRounds}).
 */
export async function publishGroupExports(
  ctx: RunLayersContext,
  group: LoopGroupNode,
  bodyCursors: ReadonlyMap<string, SessionCursor> | undefined,
  invocationId: string
): Promise<{ dropped: string[]; carried: Record<string, SessionCursor> | undefined }> {
  const scopeNodes = ctx.layers.flat();
  const { exports, dropped } = groupExports(group, bodyCursors, sourceId => {
    const { forkKey } = resolveResumeLineage(
      scopeNodes,
      group.id,
      sourceId,
      key => forkableHandle(ctx, key) !== undefined,
      ctx.resumeEntryLineages?.get(sourceId)
    );
    return forkableHandle(ctx, forkKey);
  });
  clearGroupExports(group, ctx.nodeSessionHandles, ctx.bodySessionCursors);
  const inBody = ctx.loopGroupPath.length > 0;
  const carried: Record<string, SessionCursor> = {};
  for (const { key, sourceId, cursor } of exports) {
    if (!inBody) {
      await ctx.deps.store.upsertWorkflowRunNodeSession({
        workflow_run_id: ctx.workflowRun.id,
        node_id: ctx.stepNamePrefix + exportCheckpointKey(group.id, sourceId, invocationId),
        provider: cursor.provider,
        provider_session_id: cursor.sessionId,
      });
    } else if (!scopeNodes.some(n => n.id === sourceId)) {
      // Carried with the owner cursors across iterations and pauses. A source of the
      // enclosing body is forked afresh each iteration, so its export stays in this
      // iteration's handles only.
      ctx.bodySessionCursors?.set(key, cursor);
      carried[key] = cursor;
    }
    ctx.nodeSessionHandles?.set(key, cursor);
  }
  if (dropped.length > 0) {
    getLog().info({ nodeId: group.id, dropped }, 'dag.session_branches_dropped');
  }
  return {
    dropped: [...dropped],
    carried: inBody && exportableSources(group).length > 0 ? carried : undefined,
  };
}

/**
 * A completed loop leaves, under its own id, the last session its output node completed in,
 * for a later `context: { resume: <loop> }`. Read from that node's durable records of this
 * invocation, so a loop that completes after a resume without running the node again leaves
 * the same session. Nothing is recorded when no node resumes the loop, or when the node's
 * provider reported no session.
 */
export async function publishLoopSession(
  run: Pick<LoopGroupRun, 'ctx' | 'node' | 'bodyNodes' | 'bodyStepNamePrefix' | 'execution'>
): Promise<void> {
  const { ctx, node } = run;
  const source = loopSessionNode(node);
  if (source === undefined || ctx.forkableSessionNodeIds?.has(node.id) !== true) return;
  const found = await findInterruptedIteration(run, run.execution.invocation.id);
  const records = [...(found?.rounds ?? [])]
    .sort(([left], [right]) => right - left)
    .flatMap(([round, nodes]) => {
      const record = nodes.get(source.id);
      return record?.eventType === 'node_completed' ? [{ round, record }] : [];
    });
  for (const { round, record } of records) {
    const cursor = recordedCursor(
      source,
      record,
      reason =>
        new Error(
          `Loop '${node.id}' cannot leave its session: iteration ${String(round)} node '${source.id}' ${reason}.`
        )
    );
    if (cursor === undefined) continue;
    await sessionCheckpoint(ctx, node, cursor.provider)?.(cursor.sessionId);
    ctx.nodeSessionHandles?.set(node.id, cursor);
    return;
  }
}

/**
 * The owner cursors a group held when round `nextRound` was about to start, from its body
 * nodes' durable records: what `recordSessionCursors` and {@link publishGroupExports} left
 * there live. Only completed turns count, and a skipped owner keeps its earlier cursor. A
 * record that should hold a cursor and does not fails, rather than letting the owner start over.
 */
export function ownerCursorsFromRounds(
  group: LoopGroupNode,
  bodyNodes: readonly DagNode[],
  rounds: BodyRounds,
  nextRound: number
): Map<string, SessionCursor> {
  const bodyNodeIds = new Set(bodyNodes.map(n => n.id));
  const owners = bodyNodes.filter(n =>
    isLoopGroupNode(n) ? exportableSources(n).length > 0 : ownsBodySessionCursor(n, bodyNodeIds)
  );
  const cursors = new Map<string, SessionCursor>();
  for (let round = 1; round < nextRound; round++) {
    for (const owner of owners) {
      applyOwnerRecord(cursors, owner, rounds.get(round)?.get(owner.id), reason => {
        const at = `iteration ${String(round)} node '${owner.id}'`;
        return new Error(
          `Loop '${group.id}' cannot restore named owner sessions: ${at} ${reason}.`
        );
      });
    }
  }
  return cursors;
}

const OLDER = '; history from an older Archon version does not record it, so start a new run';

/** Leave in `cursors` what one owner's latest record of a finished round left there live. */
function applyOwnerRecord(
  cursors: Map<string, SessionCursor>,
  owner: DagNode,
  record: ReadExecutionEvent | undefined,
  fail: (reason: string) => Error
): void {
  if (record?.eventType !== 'node_completed' && record?.eventType !== 'node_skipped')
    throw fail('has no finished record');
  const completed = record.eventType === 'node_completed';
  if (isLoopGroupNode(owner)) {
    clearGroupExports(owner, undefined, cursors);
    if (!completed) return;
    const exports = record.data.session_exports;
    if (exports === undefined) throw fail(`completed without its exported sessions${OLDER}`);
    for (const [key, cursor] of Object.entries(exports)) cursors.set(key, cursor);
    return;
  }
  const cursor = completed ? recordedCursor(owner, record, fail) : undefined;
  if (cursor !== undefined) cursors.set(owner.id, cursor);
}

/** The cursor a completed owner turn left, as `completedSession` builds it live. */
function recordedCursor(
  owner: DagNode,
  { data, metadata }: ReadExecutionEvent,
  fail: (reason: string) => Error
): SessionCursor | undefined {
  if (data.session_id === undefined) return undefined;
  const { provider, model } = metadata.binding;
  if (provider === undefined) throw fail('completed without the provider of its session');
  if (data.session_record === undefined && isNodeContextResume(owner.context))
    throw fail(`completed without its session's lineage${OLDER}`);
  return {
    sessionId: data.session_id,
    provider,
    ...(model?.requested !== undefined ? { model: model.requested } : {}),
    ...data.session_record,
  };
}
