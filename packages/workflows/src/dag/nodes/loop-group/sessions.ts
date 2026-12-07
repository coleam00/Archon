/**
 * How a loop group takes part in named-resume lineage (#6470): the lineage its body is
 * entered with, the sessions a body may fork, and the sessions a completed group exports.
 * The rules themselves live in `../../resume-lineage`; this module applies them to a run.
 */
import type { LoopGroupNode, SessionCursor } from '../../../schemas';
import { getLog } from '../../log';
import type { LoopGroupBodyResult, LoopGroupResume } from './loop-group-state';
import { forkableHandle, type RunLayersContext } from '../../run-context';
import {
  clearGroupExports,
  exportCheckpointKey,
  groupExports,
  isExportedSessionKey,
  lineageAt,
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
 * Returns the branches the exports gave up.
 */
export async function publishGroupExports(
  ctx: RunLayersContext,
  group: LoopGroupNode,
  bodyCursors: ReadonlyMap<string, SessionCursor> | undefined,
  invocationId: string
): Promise<string[]> {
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
    }
    ctx.nodeSessionHandles?.set(key, cursor);
  }
  if (dropped.length > 0) {
    getLog().info({ nodeId: group.id, dropped }, 'dag.session_branches_dropped');
  }
  return [...dropped];
}

/**
 * Single owner of a loop group invocation's exports at settlement: publishes on
 * completion, clears any stale export from an earlier round on failure or skip, and
 * leaves enclosing state intact while still running (e.g. suspended for approval/wait).
 */
export async function settleGroupExports(
  ctx: RunLayersContext,
  group: LoopGroupNode,
  state: LoopGroupBodyResult['state'],
  bodyCursors: ReadonlyMap<string, SessionCursor> | undefined,
  invocationId: string
): Promise<string[]> {
  if (state === 'completed') {
    return publishGroupExports(ctx, group, bodyCursors, invocationId);
  }
  if (state === 'failed' || state === 'skipped') {
    clearGroupExports(group, ctx.nodeSessionHandles, ctx.bodySessionCursors);
  }
  return [];
}
