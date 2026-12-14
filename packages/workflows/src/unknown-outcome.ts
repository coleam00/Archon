/**
 * The rule that a node whose outcome is unknown is not run again by itself. A node failure
 * of kind `outcome_unknown` says the engine does not know whether the node's side effect
 * happened. While a run holds such a failure, nothing continues it automatically: a walk
 * whose node failed over its own unknown outcome (or one of what ran under it) starts nothing
 * more and the pass fails the run at its top level, a sibling's unreadable source fails the
 * run instead of releasing it, a parent continued by itself does not re-drive a child holding
 * one, and every automatic claim of the run is refused at the claim's compare-and-swap. An
 * operator's resume by hand is the one way on.
 *
 * The fact is the stored failed-node record, folded latest-record-per-step by the fold the
 * terminal record uses, so an aggregate cannot forget it: one that does not complete over
 * the failure leaves it live. A composed fan-out whose join occurrence (its loop round)
 * completed after the failure absorbed it, an `all_done` join as today; a recomputed join
 * replays it rather than running the instance again. A loop group that completes over a
 * body failure keeps it live (issue 6327).
 *
 * A step whose latest record cannot be read (`readNodeRow`) is one more unknown outcome: the
 * row says only its type, not what the node did. Such a record names no invocation, so no join
 * absorbs it, and a walk's failing node owns it (`ownedBy` errs toward stopping).
 */
import { composeFanOutScopeParts, composeFanOutScopeSegment } from './fan-out-identity';
import type { NodeInvocation } from './schemas/node-execution';
import { RUN_STOP_REASON_METADATA_KEY, readRunStopReason } from './schemas/run-metadata';
import type { WorkflowRun } from './schemas/workflow-run';
import {
  describeUnknownOutcomes,
  NODE_STATE_EVENT_TYPES,
  type IWorkflowStore,
  type LiveUnknownOutcome,
} from './store';
import type { ResumeClaimCursor } from './store/continuation-cursors';
import { readNodeRow } from './node-record-reader';
import { spellResumeRunCommand, spellWorkflowCommand, type WorkflowCommandSurface } from './deps';
import { foldRunNodeStates, type TerminalRecordEvent } from './terminal-record';

const NODE_STATE_TYPES: ReadonlySet<string> = new Set(NODE_STATE_EVENT_TYPES);

/** The stored events the rule reads: node records, each naming the invocation that wrote it. */
export const UNKNOWN_OUTCOME_EVENT_TYPES = NODE_STATE_EVENT_TYPES;

/** One step whose latest record is a failure of kind `outcome_unknown`, or unreadable. */
export interface UnknownOutcome extends LiveUnknownOutcome {
  /**
   * Where the invocation that recorded it ran: its loop frames (`loopPath`) and the composed
   * fan-out instances around it (`fanOutPath`). `undefined` for a record without node
   * metadata or one that cannot be read; `fanOutPath` is absent on a record written before
   * that field existed.
   */
  invocation: Pick<NodeInvocation, 'loopPath' | 'fanOutPath'> | undefined;
  /**
   * The innermost composed fan-out scope of `fanOutPath` whose own join occurrence (its loop
   * round) completed after the record: that join absorbed the failure. `undefined` when the
   * failure is live; one recorded after the join's last completion, as when a recomputed
   * join ran the instance again, is live too.
   */
  absorbedBy: string | undefined;
}

/** Every step whose latest record is a failure of kind `outcome_unknown`, or unreadable. */
export function unknownOutcomes(
  run: Pick<WorkflowRun, 'id' | 'metadata'>,
  events: readonly TerminalRecordEvent[]
): UnknownOutcome[] {
  const reads = events.map(event => readNodeRow(run.id, event));
  const invocationOf = (index: number) => {
    const read = reads[index];
    return read?.readable ? read.record?.metadata?.invocation : undefined;
  };
  const lastRecord = new Map<string, number>();
  const completions = new Map<string, number[]>();
  for (const [index, event] of events.entries()) {
    // Only node records order a failure against its join: an audit event on the same step
    // (a session note, say) is not one, whatever events the caller passes. An unreadable row
    // is a node's latest record, but only a readable completion is evidence of a join.
    if (!event.step_name || !NODE_STATE_TYPES.has(event.event_type)) continue;
    lastRecord.set(event.step_name, index);
    const read = reads[index];
    if (read?.readable && read.record?.eventType === 'node_completed')
      completions.set(event.step_name, [...(completions.get(event.step_name) ?? []), index]);
  }
  // A scope's join occurrence is its fan-out node's completion in the scope's loop round.
  const joinedAfter = (scope: string, at: number): boolean => {
    const { prefix, nodeId } = composeFanOutScopeParts(scope);
    return (completions.get(prefix + nodeId) ?? []).some(
      index =>
        index > at &&
        prefix + composeFanOutScopeSegment(nodeId, invocationOf(index)?.loopPath ?? []) === scope
    );
  };
  const { nodes, unreadable } = foldRunNodeStates(run, reads);
  // The fold makes a node whose latest row is unreadable a failure of this kind too.
  return nodes
    .filter(node => node.state === 'failed' && node.failure_kind === 'outcome_unknown')
    .map(node => {
      const at = lastRecord.get(node.node_id) ?? Number.POSITIVE_INFINITY;
      const invocation = invocationOf(at);
      return {
        path: node.node_id,
        recordUnreadable: unreadable.has(node.node_id),
        invocation,
        absorbedBy: (invocation?.fanOutPath ?? [])
          .map(frame => frame.scope)
          .filter(scope => joinedAfter(scope, at))
          .at(-1),
      };
    });
}

/** The `unknownOutcomes` that no join absorbed. Empty when nothing holds the run. */
export function liveUnknownOutcomes(
  run: Pick<WorkflowRun, 'id' | 'metadata'>,
  events: readonly TerminalRecordEvent[]
): LiveUnknownOutcome[] {
  return live(unknownOutcomes(run, events));
}

const live = (outcomes: readonly UnknownOutcome[]): LiveUnknownOutcome[] =>
  outcomes
    .filter(outcome => outcome.absorbedBy === undefined)
    .map(({ path, recordUnreadable }) => ({ path, recordUnreadable }));

/**
 * Why a run holding the live unknown outcomes `outcomes` stopped, with the commands that move it
 * on, spelled for `surface`: the text a run failed with stop reason `outcome_unknown` carries.
 */
export function unknownOutcomeStopMessage(
  surface: WorkflowCommandSurface,
  workflowName: string,
  runId: string,
  outcomes: readonly LiveUnknownOutcome[]
): string {
  const { cause, them, rerun } = describeUnknownOutcomes(outcomes);
  return (
    `Workflow '${workflowName}' stopped: ${cause}, so nothing continues the run by itself.${rerun} ` +
    `Check what ${them} did, then resume it ` +
    `(${spellResumeRunCommand(surface, runId)}) or abandon it ` +
    `(${spellWorkflowCommand(surface, `abandon ${runId}`)}).`
  );
}

/**
 * The metadata write that gives an already-failed run stop reason `outcome_unknown`. Its pass
 * recorded another reason, but an automatic continuation then found it holding a live unknown
 * outcome (a record that cannot be read now, say) and was refused. Attention selects runs by
 * this reason (`isOutcomeUnknownRun`), so the refusal writes it and the run is listed until it
 * is resumed or abandoned.
 */
export const OUTCOME_UNKNOWN_STOP_METADATA: Record<string, unknown> = {
  [RUN_STOP_REASON_METADATA_KEY]: { reason: 'outcome_unknown' },
};

/** Failed with stop reason `outcome_unknown`: listed in attention until resumed or abandoned. */
export function isOutcomeUnknownRun(
  run: Pick<WorkflowRun, 'status'> & { metadata?: Record<string, unknown> }
): boolean {
  return run.status === 'failed' && readRunStopReason(run.metadata)?.reason === 'outcome_unknown';
}

/**
 * `unknownOutcomes` over the run's stored events, read as stored (`listUsageHistories`): a read
 * that replaced data it could not parse would hide an unreadable row from the rule.
 */
export async function readUnknownOutcomes(
  store: Pick<IWorkflowStore, 'listUsageHistories'>,
  run: Pick<WorkflowRun, 'id' | 'metadata'>
): Promise<UnknownOutcome[]> {
  const events = (await store.listUsageHistories([run.id], UNKNOWN_OUTCOME_EVENT_TYPES)).get(
    run.id
  );
  return unknownOutcomes(run, events ?? []);
}

/** `liveUnknownOutcomes` over the run's stored events. */
export async function readLiveUnknownOutcomes(
  store: Pick<IWorkflowStore, 'listUsageHistories'>,
  run: Pick<WorkflowRun, 'id' | 'metadata'>
): Promise<LiveUnknownOutcome[]> {
  return live(await readUnknownOutcomes(store, run));
}

/**
 * Whether a claim continues the run by itself: every cursor but an operator's resume by hand
 * (no cursor, or `ownerless`, the resume of a run whose owner is gone).
 */
export function isAutomaticClaim(cursor: ResumeClaimCursor | undefined): boolean {
  return cursor !== undefined && cursor.kind !== 'ownerless';
}
