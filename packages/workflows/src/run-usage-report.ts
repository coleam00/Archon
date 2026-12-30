import { addUnreportedChildUsage } from './dag/child-usage';
import { COST_TOLERANCE_USD, keptRunUsage } from './dag/usage';
import {
  countedUsage,
  uncountedChildNodes,
  type DagUsageFold,
  type DagUsageObservation,
  type UsageContribution,
} from './dag-usage-fold';
import { parseRunUsage, runUsageTotalFields, type RunUsageFigures } from './schemas/run-usage';
import { runGraphSchema, RUN_GRAPH_METADATA_KEY } from './schemas/terminal-record';
import {
  type MetricCoverage,
  type RunUsageReport,
  type UsageGap,
  type UnavailableMeasurementReason,
  type UsageLimitation,
  type UsageMetric,
  type UsageTotals,
} from './schemas/run-usage-report';
import { isLiveRunStatus } from './schemas/run-status';
import type { WorkflowRun } from './schemas/workflow-run';
import { DEFERRED_NODE_USAGE_EVENT_TYPE } from './node-record-serialization';

/** `metadata` holds an ended run's totals, and `status` says whether the run has ended. */
type ReportRun = Pick<WorkflowRun, 'id' | 'metadata' | 'status'>;

/**
 * Which figure a run reports. `stored` is the total its row holds. `so_far` is what its rows,
 * and its unsettled children's, have recorded: the stored total of a run that has not ended is
 * absent or left from when it last stopped (paused, failed or cancelled).
 */
export type UsageReading = 'so_far' | 'stored';

export function usageReading(run: Pick<WorkflowRun, 'status'>): UsageReading {
  return isLiveRunStatus(run.status) ? 'so_far' : 'stored';
}

/** Which run and node path a count is about. */
interface UsageNodeIdentity {
  runId: string;
  path: string;
}

/** A node the fold saw and what it recorded, before the report reduces it to a gap. */
interface EvidenceGap {
  node: UsageNodeIdentity;
  reason: UnavailableMeasurementReason | UsageLimitation['reason'];
}

/**
 * Everything the fold says about one metric. The report reduces this to a `MetricCoverage`:
 * counts and gaps, without the nodes that were fine.
 */
interface MetricEvidence {
  state: MetricCoverage['state'];
  /** The executed AI nodes that should have recorded the metric; null when unknown. */
  aiNodes: number | null;
  /** The nodes the count is over: what the run itself saw, and what its children counted. */
  population: UsageNodeIdentity[];
  contributors: UsageNodeIdentity[];
  recordedNodes: UsageNodeIdentity[];
  gaps: EvidenceGap[];
  /** Nodes whose recorded figure is a floor. */
  partial: UsageNodeIdentity[];
  limitations: UsageLimitation[];
}
export type ChildUsageReport =
  | { evidence: UsageEvidence }
  | { reason: 'child_unavailable' | 'child_cycle' };
/** A child of a node that has not settled, and that node's path. */
export type UnsettledChildReport = ChildUsageReport & { path: string };

function perMetric<T>(of: (metric: UsageMetric) => T): Record<UsageMetric, T> {
  return { usd: of('usd'), inputTokens: of('inputTokens'), outputTokens: of('outputTokens') };
}

export function validUsageAmount(metric: UsageMetric, value: unknown): value is number {
  return (
    typeof value === 'number' &&
    Number.isFinite(value) &&
    value >= 0 &&
    (metric === 'usd' || Number.isInteger(value))
  );
}

function usageAmountsAgree(
  metric: UsageMetric,
  left: number | null | undefined,
  right: number | null | undefined
): boolean {
  if (left == null || right == null) return left == null && right == null;
  return metric === 'usd' ? Math.abs(left - right) <= COST_TOLERANCE_USD : left === right;
}

type PartialUsageFigures = Pick<RunUsageFigures, 'costUsd'> & {
  tokens?: { input?: number; output?: number };
};

function usageFiguresTotals(usage: PartialUsageFigures): UsageTotals {
  return {
    usd: usage.costUsd ?? null,
    inputTokens: usage.tokens?.input ?? null,
    outputTokens: usage.tokens?.output ?? null,
  };
}

/** The figures' totals, each one null when it is not an amount a report may state. */
function reportableTotals(usage: PartialUsageFigures): UsageTotals {
  const totals = usageFiguresTotals(usage);
  const amount = (metric: UsageMetric): number | null =>
    validUsageAmount(metric, totals[metric]) ? totals[metric] : null;
  return perMetric(amount);
}

function storedTotals(run: ReportRun): UsageTotals {
  return reportableTotals(parseRunUsage(run.metadata, { partialTokens: true }));
}

function totalLimitation(
  run: ReportRun,
  metric: UsageMetric,
  total: number | null
): UsageLimitation[] {
  if (validUsageAmount(metric, total)) return [];
  const raw = run.metadata[runUsageTotalFields[metric]];
  const invalid = raw != null && !validUsageAmount(metric, raw);
  return [{ runId: run.id, reason: invalid ? 'total_invalid' : 'total_unavailable' }];
}

function uniqueNodes(nodes: readonly UsageNodeIdentity[]): UsageNodeIdentity[] {
  const seen = new Set<string>();
  return nodes.filter(node => {
    const key = nodeKey(node);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

/** Loop paths with a provider row anywhere in the fold, so one lookup answers for every row. */
function aiLoopPaths(observations: readonly DagUsageObservation[]): Set<string> {
  const paths = new Set<string>();
  for (const observation of observations)
    if (observation.nodeKind === 'loop' && observation.provider !== undefined)
      paths.add(observation.path);
  return paths;
}

function aiObservation(observation: DagUsageObservation, loopPaths: ReadonlySet<string>): boolean {
  return (
    observation.nodeKind === 'agent' ||
    (observation.nodeKind === 'loop' &&
      (observation.provider !== undefined || loopPaths.has(observation.path)))
  );
}

function bothAxesNotApplicable(observation: DagUsageObservation): boolean {
  const spend = observation.measurement;
  return (
    spend?.tokens.source === 'unavailable' &&
    spend.tokens.reason === 'not_applicable' &&
    spend.costUsd.source === 'unavailable' &&
    spend.costUsd.reason === 'not_applicable'
  );
}

function executedObservation(observation: DagUsageObservation): boolean {
  return (
    observation.eventType === 'node_completed' ||
    observation.eventType === 'node_failed' ||
    observation.eventType === 'node_suspended' ||
    observation.eventType === DEFERRED_NODE_USAGE_EVENT_TYPE
  );
}

function measurementEligibleObservation(
  observation: DagUsageObservation,
  loopPaths: ReadonlySet<string>
): boolean {
  return (
    aiObservation(observation, loopPaths) &&
    executedObservation(observation) &&
    !bothAxesNotApplicable(observation) &&
    observation.accounting !== 'aggregate' &&
    observation.accounting !== 'amendment'
  );
}

function consumedObservations(
  fold: DagUsageFold,
  loopPaths: ReadonlySet<string>
): DagUsageObservation[] {
  const selected = allContributions(fold.usageContributions)
    .map(contribution => contribution.evidence)
    .filter(observation => observation !== undefined);
  const observations = fold.observations.filter(observation => {
    if (!measurementEligibleObservation(observation, loopPaths)) return false;
    // Terminal loop usage is selected through its contribution below. A suspension has
    // no contribution, but its execution record is still the measurement evidence.
    return observation.nodeKind !== 'loop' || observation.eventType === 'node_suspended';
  });
  return [
    ...observations,
    ...selected.filter(
      observation =>
        observation.nodeKind === 'loop' && measurementEligibleObservation(observation, loopPaths)
    ),
  ];
}

function allContributions(contributions: readonly UsageContribution[]): UsageContribution[] {
  return contributions.flatMap(contribution => [
    contribution,
    ...allContributions(contribution.coveredContributions ?? []),
  ]);
}

/**
 * AI starts that no later end closes. An end counts only when it was recorded after the
 * start: rows without attempt ids share a path across reruns, and an earlier completion
 * must not close a later start. Recording only the latest matching end index per key keeps
 * matching linear even when one path has thousands of alternating starts and ends.
 */
function unfinishedAiNodes(fold: DagUsageFold, loopPaths: ReadonlySet<string>): string[] {
  const lastDeferredByPathAndInvocation = new Map<string, number>();
  const lastNonDeferredByPath = new Map<string, number>();
  const lastNonDeferredByPathAndAttempt = new Map<string, number>();
  fold.observations.forEach((end, at) => {
    if (!executedObservation(end) && end.eventType !== 'node_skipped') return;
    if (end.eventType === DEFERRED_NODE_USAGE_EVENT_TYPE) {
      lastDeferredByPathAndInvocation.set(JSON.stringify([end.path, end.invocationId ?? null]), at);
      return;
    }
    lastNonDeferredByPath.set(end.path, at);
    if (end.attemptId !== undefined)
      lastNonDeferredByPathAndAttempt.set(JSON.stringify([end.path, end.attemptId]), at);
  });
  const closedAfter = (start: DagUsageObservation, startAt: number): boolean => {
    const deferredAt = lastDeferredByPathAndInvocation.get(
      JSON.stringify([start.path, start.invocationId ?? null])
    );
    if (deferredAt !== undefined && deferredAt > startAt) return true;
    const endAt =
      start.attemptId === undefined
        ? lastNonDeferredByPath.get(start.path)
        : lastNonDeferredByPathAndAttempt.get(JSON.stringify([start.path, start.attemptId]));
    return endAt !== undefined && endAt > startAt;
  };
  return fold.observations
    .filter(
      (start, startAt) =>
        start.eventType === 'node_started' &&
        aiObservation(start, loopPaths) &&
        !closedAfter(start, startAt)
    )
    .map(start => start.path);
}

function populationLimitations(
  run: ReportRun,
  fold: DagUsageFold,
  loopPaths: ReadonlySet<string>
): UsageLimitation[] {
  const limitations: UsageLimitation[] = [];
  for (const observation of fold.observations) {
    // Cache and replay rows record a decision, not an execution. Only starts and
    // execution terminals can add a node to the measured population.
    if (observation.eventType !== 'node_started' && !executedObservation(observation)) continue;
    if (
      observation.nodeKind === undefined ||
      (observation.nodeKind === 'loop' && !aiObservation(observation, loopPaths))
    )
      limitations.push({ runId: run.id, path: observation.path, reason: 'node_kind_unavailable' });
  }
  // A planned node with no execution event is pending, not a gap: a live run must not
  // report missed usage for work it has not reached yet. A recorded graph with nodes
  // establishes that the population so far is empty rather than absent.
  const graph = runGraphSchema.safeParse(run.metadata[RUN_GRAPH_METADATA_KEY]);
  if (fold.observations.length === 0 && !(graph.success && graph.data.node_ids.length > 0))
    limitations.push({ runId: run.id, reason: 'history_absent' });
  return limitations;
}

function measurementValue(
  observation: DagUsageObservation,
  metric: UsageMetric
): number | undefined {
  const measurement =
    metric === 'usd' ? observation.measurement?.costUsd : observation.measurement?.tokens;
  if (measurement?.source !== 'provider') return undefined;
  if (metric === 'usd' && typeof measurement.value === 'number') return measurement.value;
  if (typeof measurement.value !== 'number')
    return metric === 'inputTokens' ? measurement.value.input : measurement.value.output;
  return undefined;
}

function observationCoverage(
  runId: string,
  observations: readonly DagUsageObservation[],
  metric: UsageMetric
): Pick<MetricEvidence, 'recordedNodes' | 'gaps' | 'partial' | 'limitations'> {
  const result: Pick<MetricEvidence, 'recordedNodes' | 'gaps' | 'partial' | 'limitations'> = {
    recordedNodes: [],
    gaps: [],
    partial: [],
    limitations: [],
  };
  for (const observation of observations) {
    const node = { runId, path: observation.path };
    const measurement =
      metric === 'usd' ? observation.measurement?.costUsd : observation.measurement?.tokens;
    if (measurement === undefined) {
      result.limitations.push({ runId, path: node.path, reason: 'measurement_source_absent' });
    } else if (measurement.source === 'unavailable') {
      result.gaps.push({ node, reason: measurement.reason });
    } else if (!validUsageAmount(metric, measurementValue(observation, metric))) {
      result.limitations.push({ runId, path: node.path, reason: 'record_unreadable' });
    } else {
      result.recordedNodes.push(node);
      if ('partial' in measurement && measurement.partial === true) result.partial.push(node);
    }
  }
  return result;
}

function contributionAmount(
  contribution: UsageContribution,
  metric: UsageMetric
): number | undefined {
  if (metric === 'usd') return contribution.costUsd;
  if (contribution.tokensUnknown) return undefined;
  return metric === 'inputTokens' ? contribution.tokens?.input : contribution.tokens?.output;
}

function sumContributions(
  contributions: readonly UsageContribution[],
  metric: UsageMetric
): number | undefined {
  if (metric !== 'usd' && contributions.some(contribution => contribution.tokensUnknown))
    return undefined;
  const values = contributions.flatMap(contribution => {
    const amount = contributionAmount(contribution, metric);
    return amount === undefined ? [] : [amount];
  });
  return values.length === 0 ? undefined : values.reduce((sum, value) => sum + value, 0);
}

function attributeAiContribution(
  runId: string,
  contribution: UsageContribution,
  evidence: DagUsageObservation,
  metric: UsageMetric,
  limitations: UsageLimitation[]
): UsageNodeIdentity[] {
  const amount = contributionAmount(contribution, metric);
  const typed = measurementValue(evidence, metric);
  if (amount !== undefined && !validUsageAmount(metric, amount)) {
    limitations.push({ runId, path: contribution.stepName, reason: 'record_unreadable' });
    return [];
  }
  if (!validUsageAmount(metric, amount) || !validUsageAmount(metric, typed)) return [];
  // The row's usage figure and its typed spend record one measurement twice. When they
  // disagree the row does not say which figure is right, so neither is certified.
  if (usageAmountsAgree(metric, amount, typed)) return [{ runId, path: evidence.path }];
  limitations.push({ runId, path: contribution.stepName, reason: 'record_unreadable' });
  return [];
}

function attributedContributors(
  runId: string,
  contributions: readonly UsageContribution[],
  metric: UsageMetric,
  limitations: UsageLimitation[],
  loopPaths: ReadonlySet<string>,
  reconciled: Set<string>
): UsageNodeIdentity[] {
  return contributions.flatMap(contribution => {
    const evidence = contribution.evidence;
    if (contribution.coveredContributions !== undefined) {
      if (
        !usageAmountsAgree(
          metric,
          contributionAmount(contribution, metric),
          sumContributions(contribution.coveredContributions, metric)
        )
      ) {
        limitations.push({ runId, path: contribution.stepName, reason: 'scope_unattributed' });
        return [];
      }
      for (const covered of contribution.coveredContributions) reconciled.add(covered.stepName);
      return attributedContributors(
        runId,
        contribution.coveredContributions,
        metric,
        limitations,
        loopPaths,
        reconciled
      );
    }
    if (evidence !== undefined && aiObservation(evidence, loopPaths))
      return attributeAiContribution(runId, contribution, evidence, metric, limitations);
    if (evidence?.nodeKind !== 'workflow' && contributionAmount(contribution, metric) !== undefined)
      limitations.push({ runId, path: contribution.stepName, reason: 'scope_unattributed' });
    return [];
  });
}

function metricRecord(observation: DagUsageObservation, metric: UsageMetric): string {
  const measurement = observation.measurement;
  if (measurement === undefined) return '';
  // Only the source and this metric's own figure. A partial-cost or partial-cache flag
  // says the figure is a floor; it does not make two equal figures contradict each other.
  if (metric === 'usd')
    return JSON.stringify([
      measurement.costUsd.source,
      measurement.costUsd.source === 'provider'
        ? measurement.costUsd.value
        : measurement.costUsd.reason,
    ]);
  const tokens = measurement.tokens;
  if (tokens.source !== 'provider') return JSON.stringify([tokens.source, tokens.reason]);
  return JSON.stringify([
    tokens.source,
    metric === 'inputTokens' ? tokens.value.input : tokens.value.output,
  ]);
}

function contradictoryTerminals(fold: DagUsageFold, metric: UsageMetric): UsageLimitation[] {
  const seen = new Map<string, string>();
  const limitations: UsageLimitation[] = [];
  for (const observation of fold.observations) {
    if (
      !observation.attemptId ||
      !executedObservation(observation) ||
      observation.eventType === 'node_suspended' ||
      // An amendment restates an attempt's accounting without measuring it again.
      observation.accounting === 'amendment'
    )
      continue;
    const key = JSON.stringify([observation.path, observation.attemptId]);
    const record = metricRecord(observation, metric);
    const previous = seen.get(key);
    if (previous !== undefined && previous !== record)
      limitations.push({ runId: fold.runId, path: observation.path, reason: 'record_unreadable' });
    seen.set(key, record);
  }
  return limitations;
}

function coverageState(
  total: number | null,
  population: number | null,
  contributors: readonly UsageNodeIdentity[],
  gaps: readonly EvidenceGap[],
  partial: readonly UsageNodeIdentity[],
  limitations: readonly UsageLimitation[]
): MetricCoverage['state'] {
  if (population === 0 && limitations.length === 0 && gaps.length === 0) return 'not_applicable';
  if (total === null || contributors.length === 0) return 'unknown';
  if (
    population !== null &&
    gaps.length === 0 &&
    partial.length === 0 &&
    limitations.length === 0 &&
    contributors.length === population
  )
    return 'complete';
  return 'partial';
}

function hasUnknownPopulation(limitations: readonly UsageLimitation[]): boolean {
  return limitations.some(
    limitation =>
      limitation.reason !== 'total_unavailable' &&
      limitation.reason !== 'total_invalid' &&
      limitation.reason !== 'total_mismatch' &&
      limitation.reason !== 'unfinished_execution' &&
      // The node is known to have executed; only where its figure came from is not.
      limitation.reason !== 'measurement_source_absent'
  );
}

interface ChildMetricReport {
  childId: string;
  evidence: MetricEvidence;
}

function childMetricCoverage(
  fold: DagUsageFold,
  { children, unsettledChildren }: UsageSources,
  metric: UsageMetric
): { reports: ChildMetricReport[]; limitations: UsageLimitation[] } {
  const result: { reports: ChildMetricReport[]; limitations: UsageLimitation[] } = {
    reports: [],
    limitations: [],
  };
  // The total holds an unsettled child's own figure, so there is no baseline to compare with.
  for (const [childId, child] of unsettledChildren) {
    if ('reason' in child)
      result.limitations.push({ runId: childId, path: child.path, reason: child.reason });
    else result.reports.push({ childId, evidence: child.evidence.coverage[metric] });
  }
  const settled = [...fold.reportedChildUsage].filter(([id]) => !unsettledChildren.has(id));
  for (const [childId, baseline] of settled) {
    const child = children.get(childId);
    const path = fold.childUsagePaths.get(childId)?.values().next().value;
    if (child === undefined || 'reason' in child) {
      result.limitations.push({
        runId: childId,
        path,
        reason: child?.reason ?? 'child_unavailable',
      });
      continue;
    }
    const expected = usageFiguresTotals(baseline)[metric];
    const matches = usageAmountsAgree(metric, expected, child.evidence.totals[metric]);
    const coverage = child.evidence.coverage[metric];
    result.reports.push({
      childId,
      evidence: matches ? coverage : { ...coverage, contributors: [] },
    });
    if (!matches)
      result.limitations.push({
        runId: childId,
        path,
        reason: 'child_usage_mismatch',
      });
  }
  for (const path of fold.unattributedChildUsagePaths)
    result.limitations.push({ runId: fold.runId, path, reason: 'scope_unattributed' });
  return result;
}

function wrapperPartial(
  runId: string,
  fold: DagUsageFold,
  metric: UsageMetric,
  partial: UsageNodeIdentity[]
): UsageNodeIdentity[] {
  if (metric !== 'usd') return partial;
  const next = [...partial];
  for (const contribution of allContributions(fold.usageContributions)) {
    if (contribution.costPartial !== true || contribution.evidence === undefined) continue;
    const node = { runId, path: contribution.evidence.path };
    if (next.some(item => nodeKey(item) === nodeKey(node))) continue;
    next.push(node);
  }
  return next;
}

/** Node paths the run left unfinished. */
interface UnfinishedNodes {
  ai: readonly string[];
  /** An ended run's `workflow:` nodes whose children it never counted, or their AI nodes. */
  uncounted: readonly string[];
}

function buildMetricEvidence(
  run: ReportRun,
  fold: DagUsageFold,
  totals: UsageTotals,
  metric: UsageMetric,
  sources: UsageSources,
  unfinished: UnfinishedNodes,
  loopPaths: ReadonlySet<string>
): MetricEvidence {
  const { reading, limitations: readLimitations } = sources;
  const observations = consumedObservations(fold, loopPaths);
  const evidence = observationCoverage(run.id, observations, metric);
  const child = childMetricCoverage(fold, sources, metric);
  const limitations: UsageLimitation[] = [
    ...readLimitations,
    ...populationLimitations(run, fold, loopPaths),
    ...contradictoryTerminals(fold, metric),
    ...evidence.limitations,
    ...child.limitations,
  ];
  const reconciled = new Set<string>();
  let contributors = attributedContributors(
    run.id,
    fold.usageContributions,
    metric,
    limitations,
    loopPaths,
    reconciled
  );
  // The fold marks a child opaque when an instance terminal replaces the segment that
  // reported it, before it can know whether the terminal's amount agrees with what it covered.
  // A child under a terminal that agrees still has its own evidence describing that amount.
  const opaque = new Set(
    [...fold.opaqueChildUsagePaths]
      .filter(([, paths]) => ![...paths].every(path => reconciled.has(path)))
      .map(([childId]) => childId)
  );
  const nodeOf = (path: string): UsageNodeIdentity => ({ runId: run.id, path });
  // One pass over the child reports, after attribution decides which are opaque.
  const population = uniqueNodes(
    [...observations.map(observation => observation.path), ...unfinished.ai].map(nodeOf)
  );
  const gaps: EvidenceGap[] = [...evidence.gaps];
  const partialNodes: UsageNodeIdentity[] = [...evidence.partial];
  const legacyRecorded = allContributions(fold.usageContributions).flatMap(contribution => {
    const observation = contribution.evidence;
    return observation !== undefined &&
      aiObservation(observation, loopPaths) &&
      observation.measurement === undefined &&
      validUsageAmount(metric, contributionAmount(contribution, metric))
      ? [{ runId: run.id, path: observation.path }]
      : [];
  });
  const recordedNodes: UsageNodeIdentity[] = [...evidence.recordedNodes, ...legacyRecorded];
  let childAiNodesUnknown = unfinished.uncounted.length > 0;
  for (const report of child.reports) {
    const childEvidence = report.evidence;
    if (!opaque.has(report.childId)) contributors.push(...childEvidence.contributors);
    population.push(...childEvidence.population);
    gaps.push(...childEvidence.gaps);
    // The run being read says this for the whole tree below it.
    limitations.push(
      ...childEvidence.limitations.filter(limitation => limitation.reason !== 'run_not_ended')
    );
    partialNodes.push(...childEvidence.partial);
    recordedNodes.push(...childEvidence.recordedNodes);
    childAiNodesUnknown ||= childEvidence.aiNodes === null;
  }
  gaps.push(
    ...[...unfinished.ai, ...unfinished.uncounted].map(path => ({
      node: nodeOf(path),
      reason: 'unfinished_execution' as const,
    }))
  );
  // A row the reader could not decode may be any node, so it leaves the population unknown. An
  // unreadable or contradicted figure on a node the fold already counted hides no node.
  const aiNodes =
    readLimitations.some(limitation => limitation.reason === 'record_unreadable') ||
    hasUnknownPopulation(
      limitations.filter(limitation => limitation.reason !== 'record_unreadable')
    ) ||
    childAiNodesUnknown
      ? null
      : population.length;
  if (reading === 'so_far') {
    limitations.push({ runId: run.id, reason: 'run_not_ended' });
  } else {
    const totalLimitations = totalLimitation(run, metric, totals[metric]);
    limitations.push(
      ...(aiNodes === 0
        ? totalLimitations.filter(limitation => limitation.reason === 'total_invalid')
        : totalLimitations)
    );
    const selectedTotal = usageFiguresTotals(countedUsage(fold))[metric];
    if (
      totals[metric] !== null &&
      (fold.usageContributions.length > 0 || (totals[metric] !== 0 && aiNodes === 0)) &&
      !usageAmountsAgree(metric, totals[metric], selectedTotal)
    ) {
      limitations.push({ runId: run.id, reason: 'total_mismatch' });
      contributors = [];
    }
  }
  if (totals[metric] === null) contributors = [];
  const uniqueContributors = uniqueNodes(contributors);
  const partial = wrapperPartial(run.id, fold, metric, partialNodes);
  const uniqueRecordedNodes = uniqueNodes(recordedNodes);
  return {
    state: coverageState(totals[metric], aiNodes, uniqueContributors, gaps, partial, limitations),
    aiNodes,
    population,
    contributors: uniqueContributors,
    recordedNodes: uniqueRecordedNodes,
    gaps,
    partial,
    limitations,
  };
}

/** A run's usage evidence, before it is reduced to the report a reader sees. */
export interface UsageEvidence {
  runId: string;
  /** What the run spent, as a parent whose node has not settled adds it to its own. */
  figures: RunUsageFigures;
  totals: UsageTotals;
  coverage: Record<UsageMetric, MetricEvidence>;
}

/** What a report is built from beside the run's row and its fold. */
interface UsageSources {
  reading: UsageReading;
  /** Children whose spend the run's rows report, each compared with what they report. */
  children: ReadonlyMap<string, ChildUsageReport>;
  /** Only in a `so_far` reading. A child in both maps counts here. */
  unsettledChildren: ReadonlyMap<string, UnsettledChildReport>;
  limitations: readonly UsageLimitation[];
}

export function unknownRunUsageEvidence(
  run: ReportRun,
  reason: UsageLimitation['reason'],
  reading: UsageReading = usageReading(run)
): UsageEvidence {
  const soFar = reading === 'so_far';
  const totals = soFar ? reportableTotals({}) : storedTotals(run);
  const metric = (key: UsageMetric): MetricEvidence => ({
    state: 'unknown',
    aiNodes: null,
    population: [],
    contributors: [],
    recordedNodes: [],
    gaps: [],
    partial: [],
    limitations: [
      { runId: run.id, reason },
      ...(soFar
        ? [{ runId: run.id, reason: 'run_not_ended' as const }]
        : totalLimitation(run, key, totals[key])),
    ],
  });
  return {
    runId: run.id,
    figures: soFar ? (keptRunUsage(run, undefined) ?? {}) : parseRunUsage(run.metadata),
    totals,
    coverage: perMetric(metric),
  };
}

/** What the rows hold plus what unsettled children spent beyond it, or the total a failed run keeps. */
function figuresSoFar(
  run: ReportRun,
  fold: DagUsageFold,
  unsettledChildren: UsageSources['unsettledChildren']
): RunUsageFigures {
  const recorded = addUnreportedChildUsage(
    countedUsage(fold),
    fold.reportedChildUsage,
    [...unsettledChildren].flatMap(([runId, child]) =>
      'evidence' in child ? [{ runId, usage: child.evidence.figures }] : []
    )
  );
  return keptRunUsage(run, recorded) ?? recorded;
}

/**
 * Folds the run's rows, with its children's evidence, into what each metric can say. A parent
 * keeps the contributors of a child its rows report only when the child's own total agrees with
 * the baseline the parent recorded for it.
 */
export function collectRunUsageEvidence(
  run: ReportRun,
  fold: DagUsageFold,
  options: Partial<UsageSources> = {}
): UsageEvidence {
  const sources: UsageSources = {
    reading: options.reading ?? usageReading(run),
    children: options.children ?? new Map(),
    unsettledChildren: options.unsettledChildren ?? new Map(),
    limitations: options.limitations ?? [],
  };
  const soFar = sources.reading === 'so_far';
  const figures = soFar
    ? figuresSoFar(run, fold, sources.unsettledChildren)
    : parseRunUsage(run.metadata);
  const totals = soFar ? reportableTotals(figures) : storedTotals(run);
  // The same for every metric, so read once rather than once per metric.
  const loopPaths = aiLoopPaths(fold.observations);
  const unfinished: UnfinishedNodes = {
    ai: unfinishedAiNodes(fold, loopPaths),
    uncounted: soFar ? [] : [...uncountedChildNodes(fold)],
  };
  const metric = (key: UsageMetric): MetricEvidence =>
    buildMetricEvidence(run, fold, totals, key, sources, unfinished, loopPaths);
  return {
    runId: run.id,
    figures,
    totals,
    coverage: perMetric(metric),
  };
}

/**
 * Reduces one metric's evidence to what a reader needs: the state, how many executed AI
 * nodes should have recorded the metric and how many did, and the gaps. A node appears once
 * per reason, not once per row that mentioned it. A partial measurement is only a gap when
 * nothing else explains the node: it says why the figure is a floor, and a node with no
 * figure has a more specific reason already.
 */
function reportedCoverage(runId: string, evidence: MetricEvidence): MetricCoverage {
  const recorded = new Set([...evidence.recordedNodes, ...evidence.contributors].map(nodeKey));
  const populationKeys = new Set(evidence.population.map(nodeKey));
  const gaps: UsageGap[] = [];
  const seen = new Set<string>();
  const addGap = (gap: UsageGap, onlyIfNewNode = false): void => {
    // A node can add the same limitation once per row and graph entry, so one key keeps
    // the report to one gap per occurrence.
    const key = JSON.stringify([gap.runId ?? '', gap.path ?? null, gap.reason]);
    if (seen.has(key)) return;
    if (onlyIfNewNode && gaps.some(item => item.path === gap.path && item.runId === gap.runId))
      return;
    seen.add(key);
    gaps.push(gap);
  };
  // The report's own run is known to the reader, so its gaps carry no run id.
  const childRunId = (nodeRunId: string | undefined): string | undefined =>
    nodeRunId === undefined || nodeRunId === runId ? undefined : nodeRunId;
  const inRun = (nodeRunId: string | undefined): { runId?: string } => {
    const id = childRunId(nodeRunId);
    return id === undefined ? {} : { runId: id };
  };
  // Limitations are added to the gaps after the partial nodes, so a node one of them already
  // explains is looked up in the evidence here.
  const explained = (node: UsageNodeIdentity): boolean =>
    evidence.limitations.some(
      limitation =>
        limitation.path === node.path && childRunId(limitation.runId) === childRunId(node.runId)
    );
  for (const gap of evidence.gaps)
    addGap({ path: gap.node.path, reason: gap.reason, ...inRun(gap.node.runId) });
  for (const node of evidence.partial)
    if (!explained(node))
      addGap({ path: node.path, reason: 'partial_measurement', ...inRun(node.runId) }, true);
  for (const limitation of evidence.limitations)
    addGap({
      ...inRun(limitation.runId),
      reason: limitation.reason,
      ...(limitation.path === undefined ? {} : { path: limitation.path }),
    });
  return {
    state: evidence.state,
    // A node outside the counted population (an instance wrapper) can be recorded without
    // being one of the nodes the count is over.
    recordedNodes: [...recorded].filter(key => populationKeys.has(key)).length,
    expectedNodes: evidence.aiNodes,
    gaps,
  };
}

function nodeKey(node: UsageNodeIdentity): string {
  return JSON.stringify([node.runId, node.path]);
}

/** The reader's view of a run's usage: its totals and what each metric can claim. */
export function toRunUsageReport(evidence: UsageEvidence): RunUsageReport {
  const metric = (key: UsageMetric): MetricCoverage =>
    reportedCoverage(evidence.runId, evidence.coverage[key]);
  return {
    totals: evidence.totals,
    coverage: perMetric(metric),
  };
}

export function unknownRunUsageReport(
  run: ReportRun,
  reason: UsageLimitation['reason']
): RunUsageReport {
  return toRunUsageReport(unknownRunUsageEvidence(run, reason));
}

export function buildRunUsageReport(
  run: ReportRun,
  fold: DagUsageFold,
  options: Parameters<typeof collectRunUsageEvidence>[2] = {}
): RunUsageReport {
  return toRunUsageReport(collectRunUsageEvidence(run, fold, options));
}
