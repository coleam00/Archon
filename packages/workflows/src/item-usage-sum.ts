/** What an item's runs spent together: the sum of their reports, and what it can claim. */
import { validUsageAmount } from './run-usage-report';
import type {
  MetricCoverage,
  RunUsageReport,
  UsageGap,
  UsageMetric,
  UsageTotals,
} from './schemas/run-usage-report';

/** A run whose start has not executed: no AI node ran, so no metric applies yet. */
export function notStartedUsageReport(): RunUsageReport {
  const metric = (): MetricCoverage => ({
    state: 'not_applicable',
    recordedNodes: 0,
    expectedNodes: 0,
    gaps: [],
  });
  return {
    totals: { usd: null, inputTokens: null, outputTokens: null },
    coverage: { usd: metric(), inputTokens: metric(), outputTokens: metric() },
  };
}

function aggregateMetric(
  reports: readonly RunUsageReport[],
  metric: UsageMetric,
  total: number | null,
  missingRunIds: readonly string[]
): MetricCoverage {
  const members = reports.map(report => report.coverage[metric]);
  // A member's gaps stand in its own report; only a missing run has none to stand in.
  const gaps: UsageGap[] = missingRunIds.map(runId => ({ runId, reason: 'history_unavailable' }));
  const gapless = gaps.length === 0 && members.every(member => member.gaps.length === 0);
  // A missing run leaves the item's node count unknown; children already counted in their
  // parent's report are not added again.
  const expectedNodes =
    missingRunIds.length === 0 && members.every(member => member.expectedNodes !== null)
      ? members.reduce((sum, member) => sum + (member.expectedNodes ?? 0), 0)
      : null;
  const recordedNodes = members.reduce((sum, member) => sum + member.recordedNodes, 0);
  // A run with unknown coverage recorded a figure but certified no contributor.
  const certifiedNodes = members.reduce(
    (sum, member) => sum + (member.state === 'unknown' ? 0 : member.recordedNodes),
    0
  );
  const state =
    expectedNodes === 0 && gapless
      ? 'not_applicable'
      : total === null || certifiedNodes === 0
        ? 'unknown'
        : expectedNodes !== null && gapless && certifiedNodes === expectedNodes
          ? 'complete'
          : 'partial';
  return {
    state,
    recordedNodes,
    expectedNodes,
    gaps,
  };
}

/**
 * Sums the recorded own-run totals of an item's runs, each metric on its own; a figure no run
 * recorded stays missing, and the gaps of the runs that recorded none say why.
 */
export function aggregateUsageReports(
  reports: readonly RunUsageReport[],
  options: { missingRunIds?: readonly string[] } = {}
): RunUsageReport {
  const amount = (metric: UsageMetric): number | null => {
    const values = reports.flatMap(report =>
      validUsageAmount(metric, report.totals[metric]) ? [report.totals[metric]] : []
    );
    return values.length === 0 ? null : values.reduce((sum, value) => sum + value, 0);
  };
  const totals: UsageTotals = {
    usd: amount('usd'),
    inputTokens: amount('inputTokens'),
    outputTokens: amount('outputTokens'),
  };
  const metric = (key: UsageMetric): MetricCoverage =>
    aggregateMetric(reports, key, totals[key], options.missingRunIds ?? []);
  return {
    totals,
    coverage: {
      usd: metric('usd'),
      inputTokens: metric('inputTokens'),
      outputTokens: metric('outputTokens'),
    },
  };
}
