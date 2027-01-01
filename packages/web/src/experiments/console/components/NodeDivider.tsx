import { useState, type ReactElement } from 'react';
import { Link } from 'react-router';
import type { NodeRun } from '../primitives/event';
import type { StepBinding } from '../primitives/node-execution';
import {
  formatElapsed,
  formatExactTokens,
  formatRelativeToBaseline,
  formatClock,
  formatTokens,
} from '../lib/format';
import { stepModelDetail } from '../lib/step-model';
import { useStreamContext } from '../lib/stream-context';
import type { CostScope } from '../primitives/event';
import { runDetailPath } from '../primitives/run';

interface NodeDividerProps {
  /** `step_name` — the scroll-anchor target for the graph panel. */
  nodeId: string;
  nodeName: string;
  /** The engine's state for the node. */
  status: NodeRun['status'];
  durationMs: number | null;
  timestamp: string;
  /** What the node's attempt ran on. */
  binding?: NodeRun['binding'];
  /** From `node_completed` — surfaced inline so per-node spend is visible. */
  costUsd?: NodeRun['costUsd'];
  costPartial?: NodeRun['costPartial'];
  costScope?: CostScope | null;
  numTurns?: NodeRun['numTurns'];
  tokens?: NodeRun['tokens'];
  /** From `node_completed` — surfaced under the System detail toggle. */
  stopReason?: string | null;
  /** Only set for `skipped` — `when_condition` / `trigger_rule`. */
  skipReason?: string | null;
  /** Only set for `skipped` — the evaluated gating expression. */
  skipExpr?: string | null;
  /** A fan-out node's slot record; unfinished child work qualifies a completed node. */
  fanOutOutcome?: NodeRun['fanOutOutcome'];
  /** A `bash:` or `script:` node's stdout. */
  output?: NodeRun['output'];
  /** A completed node's typed result, shown as `key=value` chips. */
  structuredOutput?: unknown;
  /** Tool calls the log shows for this node. */
  toolCallCount?: number;
  /** A failed node's error. */
  error?: string | null;
  /** A failed node's recorded failure kind, shown beside its error. */
  failureKind?: string | null;
  /** When true, surface skip reason / stop reason inline. */
  showDetail?: boolean;
  /** The run is paused at this node; its engine state is still `running`. */
  waiting?: boolean;
  /** The provider whose slot the running node waits for (`NodeRun.slotWait`). */
  slotWait?: string | null;
}

type FanOutOutcome = NonNullable<NodeRun['fanOutOutcome']>;
type FanOutSlotOutcome = FanOutOutcome['slots'][number]['outcome'];

const FAN_OUT_SLOT_LABEL: Record<FanOutSlotOutcome, string> = {
  completed: 'completed',
  failed: 'failed',
  not_started: 'not started',
  cancelled_by_engine: 'cancelled by the engine',
  cancelled_by_workflow: 'cancelled by its own workflow',
  cancelled_out_of_band: 'cancelled out of band',
  cancelled_unattributed: 'cancelled, cause not recorded',
};

const FAN_OUT_SLOT_DISPLAY_LIMIT = 10;

/** Unfinished child work under a fan-out node; the "more" count comes from the stored tally. */
function FanOutQualifier({ outcome }: { outcome: NodeRun['fanOutOutcome'] }): ReactElement | null {
  if (outcome === undefined) return null;
  const { tally } = outcome;
  const unfinished = tally.total - tally.completed;
  if (unfinished === 0) return null;
  const counts = (Object.keys(FAN_OUT_SLOT_LABEL) as FanOutSlotOutcome[])
    .filter(key => key !== 'completed' && tally[key] > 0)
    .map(key => `${String(tally[key])} ${FAN_OUT_SLOT_LABEL[key]}`);
  const shown = outcome.slots
    .filter(slot => slot.outcome !== 'completed')
    .slice(0, FAN_OUT_SLOT_DISPLAY_LIMIT);
  const more = unfinished - shown.length;
  return (
    <details className="ml-17 font-mono text-console-11 text-warning">
      <summary className="cursor-pointer">
        {`${String(unfinished)} of ${String(tally.total)} children did not complete (${counts.join(', ')})`}
      </summary>
      <ul className="mt-1 flex flex-col gap-0.5 text-text-secondary">
        {shown.map(slot => (
          <li key={slot.index}>
            {`item ${String(slot.index)}: ${FAN_OUT_SLOT_LABEL[slot.outcome]}`}
            {'cancel_reason' in slot && slot.cancel_reason ? ` (${slot.cancel_reason})` : ''}
            {'child_run_id' in slot ? (
              <>
                {' — '}
                <Link
                  className="underline"
                  to={runDetailPath({ id: slot.child_run_id, projectId: null })}
                >
                  {`run ${slot.child_run_id.slice(0, 8)}`}
                </Link>
              </>
            ) : null}
            {'error' in slot && slot.error ? ` — ${slot.error}` : ''}
          </li>
        ))}
        {more > 0 ? <li>{`and ${String(more)} more`}</li> : null}
      </ul>
    </details>
  );
}

const STATUS_LABEL: Record<NodeDividerProps['status'], string> = {
  pending: 'pending',
  running: 'running',
  completed: 'completed',
  failed: 'failed',
  skipped: 'skipped',
};

const STATUS_COLOR: Record<NodeDividerProps['status'], string> = {
  pending: 'text-text-tertiary',
  running: 'text-text-tertiary',
  completed: 'text-success',
  failed: 'text-error',
  skipped: 'text-text-tertiary',
};

// Per-node spend, surfaced inline next to the status. Sub-cent costs keep
// more precision so cheap nodes don't all read "$0.00". A scope total restates
// spend other nodes already show, so it is labelled rather than read as this
// node's own.
function formatNodeCost(
  costUsd: NodeDividerProps['costUsd'],
  costScope: NodeDividerProps['costScope'],
  costPartial: NodeDividerProps['costPartial']
): string {
  if (costUsd === 'not_reported') return ' · cost not reported';
  if (typeof costUsd !== 'number' || !Number.isFinite(costUsd) || costUsd < 0) return '';
  const digits = costUsd >= 0.01 ? 2 : 4;
  let amount = costUsd.toFixed(digits);
  if (costPartial && Number(amount) > costUsd) {
    amount = (Number(amount) - 10 ** -digits).toFixed(digits);
  }
  return ` · ${costScope === 'total' ? 'total ' : ''}${costPartial ? 'at least ' : ''}$${amount}`;
}

function formatTurns(numTurns: NodeDividerProps['numTurns']): string {
  if (numTurns === 'not_reported') return ' · turns not reported';
  return typeof numTurns === 'number' && numTurns > 0 ? ` · ${numTurns.toString()}t` : '';
}

function NodeTokens({ tokens }: Pick<NodeDividerProps, 'tokens'>): ReactElement | null {
  if (tokens === null || tokens === undefined) return null;
  if (tokens === 'not_reported') return <> · tokens not reported</>;
  return <span title={formatExactTokens(tokens)}>{` · tokens ${formatTokens(tokens)}`}</span>;
}

/**
 * The provider, model and effort the node ran on. A provider can answer with another model than
 * the one requested, so both show when they differ.
 */
function NodeModel({ binding }: { binding: StepBinding }): ReactElement {
  const { model, resolvedModel } = binding;
  let title = `Requested model: ${model ?? "the provider's default"}`;
  let ran = '';
  if (resolvedModel === 'not_reported') {
    title += '; resolved model not reported';
    if (model === undefined) ran = ' · model not reported';
  } else if (resolvedModel !== null) {
    title += `; resolved model: ${resolvedModel}`;
    if (resolvedModel !== model) ran = ` · ran ${resolvedModel}`;
  }
  return (
    <span className="text-text-tertiary" title={title}>
      {` · ${stepModelDetail(binding)}${ran}`}
    </span>
  );
}

function formatToolCallCount(count: number): string {
  if (count === 0) return '';
  return ` · ${count.toString()} tool call${count === 1 ? '' : 's'}`;
}

/** What the node left behind: a failed node's error, a `bash:` or `script:` node's stdout. */
function NodeResult({
  nodeName,
  output,
  error,
  failureKind,
}: Pick<NodeDividerProps, 'nodeName' | 'output' | 'error' | 'failureKind'>): ReactElement {
  return (
    <>
      {error !== null && error !== undefined && error !== '' ? (
        <pre className="ml-17 max-h-60 overflow-y-auto whitespace-pre-wrap rounded border border-error/30 bg-error/[0.06] px-3 py-2 font-mono text-console-12 text-text-primary [overflow-wrap:anywhere]">
          {failureKind ? `(${failureKind}) ` : ''}
          {error}
        </pre>
      ) : null}
      {output !== null && output !== undefined ? (
        <div className="ml-17">
          <pre
            aria-label={`Output of ${nodeName}`}
            className="max-h-60 overflow-y-auto whitespace-pre-wrap rounded border border-border/60 bg-surface-inset px-3 py-2 font-mono text-console-12 text-text-secondary [overflow-wrap:anywhere]"
          >
            {output.text}
          </pre>
          {output.truncated ? (
            <p className="mt-1 font-mono text-console-10 text-text-tertiary">
              Output truncated; this is the head the engine stored with the node.
            </p>
          ) : null}
        </div>
      ) : null}
    </>
  );
}

const RESULT_CHIPS_SHOWN = 4;
const RESULT_VALUE_MAX = 40;

function compact(value: unknown): string {
  return typeof value === 'string' ? value : (JSON.stringify(value) ?? String(value));
}

/** A node's typed result at a glance: one `key=value` chip per top-level field. */
function ResultChips({ value }: { value: unknown }): ReactElement | null {
  const [expanded, setExpanded] = useState(false);
  if (value === null || value === undefined) return null;
  const chips: [string | null, string][] =
    typeof value === 'object' && !Array.isArray(value)
      ? Object.entries(value).map(([key, field]) => [key, compact(field)])
      : [[null, compact(value)]];
  if (chips.length === 0) return null;
  const shown = expanded ? chips : chips.slice(0, RESULT_CHIPS_SHOWN);
  const hidden = chips.length - shown.length;
  return (
    <div className="ml-17 flex flex-wrap items-center gap-1.5 font-mono text-console-11">
      {shown.map(([key, text], idx) => (
        <span
          key={key ?? idx}
          title={text.length > RESULT_VALUE_MAX ? text : undefined}
          className="rounded border border-border/60 bg-surface-inset px-1.5 py-px text-text-secondary"
        >
          {key !== null ? <span className="text-text-tertiary">{key}=</span> : null}
          {text.length > RESULT_VALUE_MAX ? `${text.slice(0, RESULT_VALUE_MAX)}…` : text}
        </span>
      ))}
      {chips.length > RESULT_CHIPS_SHOWN ? (
        <button
          type="button"
          onClick={() => {
            setExpanded(v => !v);
          }}
          className="text-text-tertiary hover:text-text-primary"
        >
          {expanded ? 'show fewer' : `+${hidden.toString()} more`}
        </button>
      ) : null}
    </div>
  );
}

/**
 * Thin divider heading one DAG node — exactly one per node.
 *   left gutter:  relative timestamp (mono)
 *   left label:   node name in mono
 *   right label:  status, duration, cost, model, turns and tokens, as recorded
 *
 * The id targets a scrollIntoView from the graph panel.
 */
/** The row's state: a paused run's wait, a wait for a provider slot, or the engine's state. */
function statusLabel(status: NodeRun['status'], waiting: boolean, slotWait: string | null): string {
  if (waiting) return 'waiting';
  if (slotWait !== null) return `waiting for a ${slotWait} slot`;
  return STATUS_LABEL[status];
}

export function NodeDivider({
  nodeId,
  nodeName,
  status,
  durationMs,
  timestamp,
  binding = null,
  costUsd,
  costPartial,
  costScope,
  numTurns,
  tokens,
  stopReason,
  skipReason,
  skipExpr,
  fanOutOutcome,
  output,
  structuredOutput,
  toolCallCount = 0,
  error,
  failureKind,
  showDetail = false,
  waiting = false,
  slotWait = null,
}: NodeDividerProps): ReactElement {
  const { runStartedAt } = useStreamContext();
  const displayed = formatRelativeToBaseline(timestamp, runStartedAt);
  const wallClock = formatClock(timestamp);
  const dur =
    durationMs !== null && durationMs > 0
      ? ` · ${formatElapsed(Math.floor(durationMs / 1000))}`
      : '';
  const cost = formatNodeCost(costUsd, costScope, costPartial);

  const hasStopDetail =
    status !== 'skipped' &&
    showDetail &&
    stopReason !== null &&
    stopReason !== undefined &&
    stopReason.length > 0;

  const hasSkipDetail =
    status === 'skipped' &&
    showDetail &&
    skipReason !== null &&
    skipReason !== undefined &&
    skipReason.length > 0;

  // One divider per node now, so the scroll-anchor id is always present and
  // keyed by nodeId (matches the graph panel's getElementById target).
  return (
    <div
      id={`node-transition-${nodeId}`}
      className="flex flex-col gap-1 border-b border-border/60 py-2.75"
    >
      <div className="flex items-center gap-4">
        <time
          dateTime={timestamp}
          title={wallClock}
          className="w-14 shrink-0 font-mono text-console-12 tabular-nums text-text-tertiary"
        >
          {displayed}
        </time>
        <span className="font-mono text-console-13 font-semibold text-text-primary">
          {nodeName}
        </span>
        {/* Dashed leader line (design v3 .log-line). */}
        <div
          className="h-px flex-1"
          style={{
            background:
              'repeating-linear-gradient(90deg, var(--border) 0 4px, transparent 4px 8px)',
          }}
          aria-hidden
        />
        <span
          className={`font-mono text-console-12 ${waiting ? 'text-warning' : STATUS_COLOR[status]}`}
        >
          {statusLabel(status, waiting, slotWait)}
          {dur}
          {cost}
          {binding !== null ? <NodeModel binding={binding} /> : null}
          {formatTurns(numTurns)}
          <NodeTokens tokens={tokens} />
          {formatToolCallCount(toolCallCount)}
        </span>
      </div>
      {hasStopDetail ? (
        <div className="ml-17 flex flex-wrap items-baseline gap-x-2 font-mono text-console-10 text-text-tertiary">
          <span>stop</span>
          <span className="text-text-secondary">{stopReason}</span>
        </div>
      ) : null}
      {hasSkipDetail ? (
        <div className="ml-17 flex flex-wrap items-baseline gap-x-2 font-mono text-console-10 text-text-tertiary">
          <span>reason</span>
          <span className="text-text-secondary">{skipReason}</span>
          {skipExpr !== null && skipExpr !== undefined && skipExpr.length > 0 ? (
            <>
              <span>expr</span>
              <span className="text-text-secondary">{skipExpr}</span>
            </>
          ) : null}
        </div>
      ) : null}
      <ResultChips value={structuredOutput} />
      <NodeResult nodeName={nodeName} output={output} error={error} failureKind={failureKind} />
      <FanOutQualifier outcome={fanOutOutcome} />
    </div>
  );
}
