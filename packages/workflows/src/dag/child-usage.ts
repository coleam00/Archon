import { childUsageSchema } from '../schemas/node-execution';
import { readSubrunMetadata } from '../schemas/run-metadata';
import type { WorkflowRun } from '../schemas/workflow-run';
import { tokenUsageSchema, type TokenUsage } from '@archon/provider-contract';
import type { DagResumeSnapshot } from '../store';
import { sumFanOutTokens, sumReportedCost, type RunUsageFigures } from './usage';

const tokenAxes = tokenUsageSchema
  .omit({ cachePartial: true, total: true, cost: true, calls: true, callsPartial: true })
  .keyof().options;

export function reportedChildUsage(usage: RunUsageFigures & { childRunId: string }) {
  return childUsageSchema.parse(usage);
}

/** Child totals are cumulative; parent events must carry only spend not already reported. */
export function unreportedChildUsage(
  total: RunUsageFigures,
  reportedByChild: DagResumeSnapshot['reportedChildUsage'],
  childRunId: string
): RunUsageFigures {
  const reported = reportedByChild?.get(childRunId);
  if (reported === undefined) return total;
  const tokensUnknown = total.tokensUnknown === true || reported.tokensUnknown === true;
  let tokens: TokenUsage | undefined;
  if (!tokensUnknown && total.tokens !== undefined) {
    tokens = { ...total.tokens };
    for (const axis of tokenAxes) {
      const value = total.tokens[axis];
      if (value !== undefined) tokens[axis] = Math.max(0, value - (reported.tokens?.[axis] ?? 0));
    }
  }
  return {
    costUsd:
      total.costUsd === undefined
        ? undefined
        : Math.max(0, total.costUsd - (reported.costUsd ?? 0)),
    tokens,
    tokensUnknown,
  };
}

/** The child runs started by one of `nodes` (`unsettledChildNodes`), each with that node's path. */
export function childrenOfNodes(
  children: readonly WorkflowRun[],
  nodes: ReadonlySet<string>
): { run: WorkflowRun; path: string }[] {
  return children.flatMap(run => {
    const { parentNodeId } = readSubrunMetadata(run.metadata);
    return parentNodeId !== undefined && nodes.has(parentNodeId)
      ? [{ run, path: parentNodeId }]
      : [];
  });
}

/** A run's own recorded figures plus what its unsettled children spent beyond what it reported. */
export function addUnreportedChildUsage(
  own: RunUsageFigures,
  reportedByChild: DagResumeSnapshot['reportedChildUsage'],
  children: readonly { runId: string; usage: RunUsageFigures }[]
): RunUsageFigures {
  const contributions = [
    own,
    ...children.map(({ runId, usage }) => unreportedChildUsage(usage, reportedByChild, runId)),
  ];
  return {
    costUsd: sumReportedCost(contributions),
    tokens: sumFanOutTokens(contributions),
    tokensUnknown: contributions.some(usage => usage.tokensUnknown),
  };
}
