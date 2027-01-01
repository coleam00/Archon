import { formatSkipCause } from '@archon/workflows/skip-cause';
import { formatDuration } from '@archon/paths/duration';
import type { CliReaders } from '../utils/command-host';
import {
  describeUnfinishedFanOut,
  fanOutSlotOutcomeLabel,
  type FanOutOutcome,
} from '@archon/workflows/schemas/fan-out-outcome';
import { PROVIDER_EVENT_ROW_TYPES } from '@archon/workflows/store';
import type { WorkflowEventRow } from '@archon/workflows/schemas/workflow-event';
import type { WorkflowRun } from '@archon/workflows/schemas/workflow-run';
import { CLI_WORKFLOW_SURFACE, spellRunCommand } from '@archon/workflows/deps';
import { buildLoopRounds } from '@archon/workflows/terminal-record';
import { buildNodeSummaries, previewOutput, type NodeSummary } from '@archon/workflows/run-nodes';
import { shortError } from '@archon/workflows/short-error';
import type { LoopRoundNode } from '@archon/workflows/schemas/loop-rounds';
import { getLog } from './workflow-shared';

/** Non-completed slots shown under a fan-out node; the tally still counts every slot. */
const FAN_OUT_SLOT_DISPLAY_LIMIT = 10;

/**
 * Lines describing a fan-out node's unfinished child work, or none when every slot
 * completed. The "more" count comes from the stored tally, never from the shown list.
 */
export function formatFanOutOutcome(outcome: FanOutOutcome | undefined): string[] {
  if (outcome === undefined) return [];
  const { tally } = outcome;
  const unfinished = tally.total - tally.completed;
  if (unfinished === 0) return [];
  const shown = outcome.slots
    .filter(slot => slot.outcome !== 'completed')
    .slice(0, FAN_OUT_SLOT_DISPLAY_LIMIT)
    .map(slot => {
      const reason =
        'cancel_reason' in slot && slot.cancel_reason ? ` (${slot.cancel_reason})` : '';
      const parts = [
        `item ${String(slot.index)}: ${fanOutSlotOutcomeLabel(slot.outcome)}${reason}`,
        ...('child_run_id' in slot ? [`run ${slot.child_run_id}`] : []),
        ...('error' in slot && slot.error !== undefined
          ? ['child_run_id' in slot ? shortError(slot.error, slot.child_run_id) : slot.error]
          : []),
      ];
      return `  ${parts.join(' — ')}`;
    });
  const more = unfinished - shown.length;
  return [
    `Fan-out work: ${describeUnfinishedFanOut(tally)}`,
    ...shown,
    ...(more > 0 ? [`  … and ${String(more)} more (see --json)`] : []),
  ];
}

export { formatSkipCause } from '@archon/workflows/skip-cause';

/**
 * Keep query failure distinct from an empty history: human output can retain the
 * run summary with a warning, while JSON callers must fail the request.
 */
export async function fetchVerboseEvents(
  host: CliReaders,
  runId: string,
  rawEvents: boolean
): Promise<{ events: WorkflowEventRow[]; failed: boolean }> {
  try {
    const { store } = host.deps;
    // A long run has thousands of provider events, which only a caller that prints raw rows needs.
    const events = rawEvents
      ? await store.listWorkflowEvents(runId)
      : await store.listWorkflowEvents(runId, { excludeEventTypes: PROVIDER_EVENT_ROW_TYPES });
    return { events, failed: false };
  } catch (error) {
    getLog().warn({ err: error as Error, runId }, 'cli.workflow_events_fetch_failed');
    return { events: [], failed: true };
  }
}

/**
 * A run's nodes as an indented "Nodes:" block, for `workflow status --verbose` and
 * `workflow get --verbose`. None when the run has no node events.
 */
export function verboseNodeLines(events: readonly WorkflowEventRow[]): string[] {
  const nodes = buildNodeSummaries(events);
  if (nodes.length === 0) return [];
  return [
    '  Nodes:',
    ...nodes.flatMap(node => [
      formatNodeHeading(node),
      ...formatNodeDetails(node).map(line => `        ${line}`),
    ]),
  ];
}

/**
 * A run's loop rounds as an indented "Rounds:" block, one header per round and its body
 * nodes in the Nodes block's style. None when the run ran no loop.
 */
export function loopRoundLines(
  run: Pick<WorkflowRun, 'id' | 'metadata'>,
  events: readonly WorkflowEventRow[]
): string[] {
  const rounds = buildLoopRounds(run, events);
  if (rounds.length === 0) return [];
  return [
    '  Rounds:',
    ...rounds.flatMap(round => [
      `    ${round.loop_group_path
        .map(frame => `${frame.groupId} round ${String(frame.iteration)}`)
        .join(' › ')}`,
      ...round.nodes.flatMap(node => {
        const summary = roundNodeSummary(node);
        return [
          `  ${formatNodeHeading(summary)}`,
          ...formatNodeDetails(summary).map(line => `          ${line}`),
        ];
      }),
    ]),
  ];
}

/** A round's node in the Nodes block's terms, so both blocks render one way. */
function roundNodeSummary(node: LoopRoundNode): NodeSummary {
  const summary: NodeSummary = { nodeId: node.node_id, state: node.state };
  if (node.duration_ms !== undefined) summary.durationMs = node.duration_ms;
  if (node.output !== undefined) summary.outputPreview = previewOutput(node.output);
  if (node.error !== undefined) summary.error = node.error;
  if (node.failure_kind !== undefined) summary.failureKind = node.failure_kind;
  if (node.cause !== undefined) summary.cause = node.cause;
  if (node.fan_out_outcome !== undefined) summary.fanOutOutcome = node.fan_out_outcome;
  return summary;
}

function formatNodeHeading(node: NodeSummary): string {
  const iconMap: Record<NodeSummary['state'], string> = {
    completed: '✓',
    failed: '✗',
    skipped: '-',
    running: '◌',
    pending: '○',
  };
  const icon = iconMap[node.state];
  const duration = node.durationMs !== undefined ? ` (${formatDuration(node.durationMs)})` : '';
  const stateLabel = node.state === 'running' || node.state === 'pending' ? ` (${node.state})` : '';
  const skipCause = node.cause ? ` (${formatSkipCause(node.cause)})` : '';
  return `    ${icon} ${node.nodeId}${duration}${stateLabel}${skipCause}`;
}

function formatNodeDetails(node: NodeSummary): string[] {
  const lines: string[] = [];

  if (node.outputPreview !== undefined) {
    lines.push(`Output: ${node.outputPreview}`);
  }
  if (node.error !== undefined) {
    // The recorded kind is the name a `retry.on_error` policy targets, so it is shown.
    const kind = node.failureKind === undefined ? '' : `(${node.failureKind}) `;
    lines.push(`Error:  ${kind}${node.error}`);
  }
  lines.push(...formatFanOutOutcome(node.fanOutOutcome));
  if (node.sessionIds !== undefined) {
    const label = node.sessionIds.length === 1 ? 'Session' : 'Sessions';
    lines.push(`${label}: ${node.sessionIds.join(', ')}`);
  }
  if (node.blockedOnChildRunId !== undefined) {
    const abandon = spellRunCommand(CLI_WORKFLOW_SURFACE, 'abandon', node.blockedOnChildRunId);
    lines.push(`Abandon: ${abandon}`);
  }
  return lines;
}
