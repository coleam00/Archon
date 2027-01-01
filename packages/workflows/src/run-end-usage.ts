/**
 * What a run has spent when it is ended while no node of it runs: an operator's cancel or abandon
 * of a run no process executes, the engine's end of one, or a signal that stopped its executor. No
 * executor is left to store the total, so whoever ends it reads the total here and commits it with
 * that end (`runEndUsageWrite`). The figures are the live reading's (`readRunEvidence`); nothing is summed
 * a second way.
 */
import { tellOperator } from '@archon/paths/operator-warning';
import { createLogger } from '@archon/paths';
import { addUnreportedChildUsage, reportedChildUsage } from './dag/child-usage';
import { unsettledChildNodes, type DagUsageFold } from './dag-usage-fold';
import { observeExecutionSpend } from './node-execution';
import {
  DEFERRED_NODE_USAGE_EVENT_TYPE,
  type SerializedDeferredNodeUsageEvent,
} from './node-record-serialization';
import { usageReading, type UnsettledChildReport, type UsageReading } from './run-usage-report';
import {
  readRunEvidence,
  readRuns,
  type RunEvidence,
  type RunUsageReadStore,
} from './run-usage-read';
import type { WorkflowRun } from './schemas/workflow-run';
import type { RunEndUsage } from './store';

let cachedLog: ReturnType<typeof createLogger> | undefined;
function getLog(): ReturnType<typeof createLogger> {
  return (cachedLog ??= createLogger('workflow.run-end-usage'));
}

const UNREADABLE: RunEndUsage = { rows: [] };

const NOT_APPLICABLE = { source: 'unavailable', reason: 'not_applicable' } as const;

/** A failed run's rows are read too: its process may have died before it stored what they say. */
function endReading(run: WorkflowRun): UsageReading {
  return run.status === 'failed' ? 'so_far' : usageReading(run);
}

/**
 * Reads what each run has spent, right before its end and after its processes are stopped. No
 * node of the runs may still run (`RunEndUsage`). Never throws, so no end fails on it: a
 * run whose spend could not be read ends with an unknown total.
 */
export async function readRunEndUsage(
  store: RunUsageReadStore,
  runIds: readonly string[]
): Promise<Map<string, RunEndUsage>> {
  const usage = new Map(runIds.map(id => [id, UNREADABLE]));
  try {
    // Read again: a process stopped since the caller read the runs may have written meanwhile.
    const read = await readRunEvidence(store, await readRuns(store, runIds), endReading);
    for (const [id, evidence] of read) usage.set(id, endUsage(id, evidence));
  } catch (error) {
    // Only the name: a database error's message can quote a stored value.
    getLog().error(
      { errorName: error instanceof Error ? error.name : typeof error, runIds },
      'run_end_usage.read_failed'
    );
    tellOperator(
      `What these runs used could not be read, so it is recorded as unknown: ${runIds.join(', ')}.`
    );
  }
  return usage;
}

function endUsage(runId: string, { evidence, fold, unsettledChildren }: RunEvidence): RunEndUsage {
  if (fold === undefined) return UNREADABLE;
  // Without the list of children no row may claim to name them; the report then says partial.
  const nodes = unsettledChildren === undefined ? [] : [...unsettledChildNodes(fold)];
  return {
    figures: evidence.figures,
    rows: nodes.map(path =>
      childAccountingRow(
        runId,
        path,
        [...(unsettledChildren ?? [])].filter(([, child]) => child.path === path),
        fold
      )
    ),
  };
}

/**
 * The row a finished `workflow:` node would have left of its children: what each has spent in all,
 * and as the row's own spend what no earlier row of the run reported. A child that could not be
 * read is named without figures.
 */
function childAccountingRow(
  runId: string,
  path: string,
  children: readonly (readonly [string, UnsettledChildReport])[],
  fold: DagUsageFold
): SerializedDeferredNodeUsageEvent {
  const named = children.map(([childRunId, child]) =>
    reportedChildUsage({ ...('evidence' in child ? child.evidence.figures : {}), childRunId })
  );
  const { costUsd, tokens, tokensUnknown } = addUnreportedChildUsage(
    {},
    fold.reportedChildUsage,
    named.map(({ childRunId, ...usage }) => ({ runId: childRunId, usage }))
  );
  return {
    workflow_run_id: runId,
    step_name: path,
    event_type: DEFERRED_NODE_USAGE_EVENT_TYPE,
    data: {
      child_usage: named,
      spend: observeExecutionSpend(
        {
          tokens: NOT_APPLICABLE,
          costUsd: NOT_APPLICABLE,
          stopReason: NOT_APPLICABLE,
          numTurns: NOT_APPLICABLE,
        },
        { costUsd, tokens, tokensUnknown }
      ),
      ...(costUsd === undefined ? {} : { cost_usd: costUsd }),
      ...(tokens === undefined ? {} : { tokens }),
    },
  };
}
