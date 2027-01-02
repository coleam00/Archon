import type { ReactElement } from 'react';
import { runPhaseStart, type Run } from '../primitives/run';
import {
  runStatusLabel,
  statusGlyph,
  statusLabel,
  statusTextClass,
  workflowEnding,
} from '../lib/run-status';
import { formatElapsed, elapsedSince, formatDateTime, ensureUtc } from '../lib/format';
import { TextLines } from './AttentionEntryList';
import { ReportedCost, ReportedTokens } from './ReportedCost';
import { RunOutcomeBadge } from './RunOutcomeBadge';
import { RunReturnDetails } from './RunReturnDetails';

/**
 * Lifecycle bookends for the run log. The node transitions in between are
 * already rendered by RunStream (NodeDivider); these mark where the run began
 * and how it ended so the log is a complete story rather than a tool dump.
 */
export function RunStartedLine({ run }: { run: Run }): ReactElement {
  return (
    <>
      <div className="flex items-center gap-2 py-1 text-console-11">
        <span aria-hidden className="text-[color:var(--running)]">
          ▶
        </span>
        <span className="font-medium text-text-secondary">Workflow {run.workflow} started</span>
        <time className="font-mono text-text-tertiary" dateTime={ensureUtc(run.startedAt)}>
          {formatDateTime(run.startedAt)}
        </time>
        <div className="h-px flex-1 bg-border/50" aria-hidden />
      </div>
      {run.userMessage !== '' ? (
        <div className="ml-1.75 border-l-2 border-border/60 pl-3 text-console-11 text-text-tertiary">
          {run.userMessage}
        </div>
      ) : null}
    </>
  );
}

const TERMINAL = new Set<Run['status']>(['completed', 'failed', 'cancelled']);

export function RunFinishedLine({ run }: { run: Run }): ReactElement | null {
  if (!TERMINAL.has(run.status)) return null;
  const label = runStatusLabel(run);
  const duration = formatElapsed(elapsedSince(runPhaseStart(run), run.finishedAt ?? undefined));

  // The engine's own account of why the run failed or was stopped. A failed node shows its error on
  // its own row; a launch failure has no node and no message to carry the reason, so
  // without this the log ends on a bare label.
  const record = run.status === 'failed' ? run.terminalRecord : null;
  const failure = record?.first_failed_node == null ? (record?.error ?? null) : null;
  const ending = workflowEnding(run);

  return (
    <>
      <div className="mt-2 flex flex-wrap items-center gap-2 py-1 text-console-11">
        <div className="h-px flex-1 bg-border/50" aria-hidden />
        <span aria-hidden className={statusTextClass[run.status]}>
          {statusGlyph[run.status]}
        </span>
        <span className={`font-medium ${statusTextClass[run.status]}`}>{label}</span>
        <RunOutcomeBadge outcome={run.outcome} terminalRecord={run.terminalRecord} />
        <span className="font-mono text-text-tertiary">
          in {duration}
          {run.activePhaseStartedAt != null ? ' since it last started' : ''}
          {run.cost !== null ? ' · ' : ''}
          <ReportedCost cost={run.cost} />
          {run.tokens !== null ? ' · ' : ''}
          <ReportedTokens tokens={run.tokens} />
        </span>
      </div>
      <RunReturnDetails terminalRecord={run.terminalRecord} currentItem={run.currentItem} />
      {failure !== null && failure !== '' ? (
        <div role="alert" className="mt-2 rounded border border-error/30 bg-error/[0.06] px-4 py-3">
          <p className="text-console-10 font-semibold uppercase tracking-console-label text-error">
            {label === statusLabel.failed ? 'Why it failed' : 'Why it stopped'}
          </p>
          <p className="mt-1 whitespace-pre-wrap font-mono text-console-12 text-text-primary [overflow-wrap:anywhere]">
            {failure}
          </p>
        </div>
      ) : null}
      {run.stopFactsLines !== undefined && run.stopFactsLines.length > 0 ? (
        <section
          aria-label="Beside it"
          className="mt-2 rounded border border-border/60 px-4 py-3 [overflow-wrap:anywhere]"
        >
          <p className="text-console-10 font-semibold uppercase tracking-console-label text-text-tertiary">
            Beside it
          </p>
          <TextLines lines={run.stopFactsLines} />
        </section>
      ) : null}
      {/* A status, not an alert, and not in error colours: the workflow ended the run as its author meant. */}
      {ending !== null ? (
        <div role="status" className="mt-2 rounded border border-border/60 px-4 py-3">
          <p className="text-console-10 font-semibold uppercase tracking-console-label text-text-tertiary">
            Why it ended
          </p>
          <p className="mt-1 whitespace-pre-wrap font-mono text-console-12 text-text-primary [overflow-wrap:anywhere]">
            {`At node '${ending.nodeId}': ${ending.reason}`}
          </p>
        </div>
      ) : null}
    </>
  );
}
