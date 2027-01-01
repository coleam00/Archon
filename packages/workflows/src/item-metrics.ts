/**
 * Evaluate the item metrics packs declare (`schemas/item-metric.ts`) over the window read
 * of a project's items. The semantics are fixed here; what a figure means is the pack's.
 */
import type { ItemRecord } from './item-read';
import { readWindowRecords, type ItemWindowQuery, type ItemWindowSource } from './item-window';
import { discoverItemMetrics } from './metric-views';
import { workflowInPack } from './run-pack';
import type {
  ItemMetricCondition,
  ItemMetricDefinition,
  ItemMetricFigures,
  ItemMetricResult,
  ItemMetricRunFilter,
  ItemMetricsReport,
  ItemMetricTimePoint,
} from './schemas/item-metric';
import type { LiveWorkflowSourceRoots } from './workflow-source/roots';

const HOUR_MS = 3_600_000;

type ReadItem = Pick<ItemRecord, 'runs' | 'merged' | 'answers'>;

/**
 * The parts of an item a definition can name, as the declaring pack sees them. A run has
 * `ownWorkflow` (`workflowInPack`) and not its public name, which another pack's workflow
 * can share and which an install changes.
 */
interface MeasuredItem extends Pick<ReadItem, 'merged' | 'answers'> {
  runs: (Pick<ReadItem['runs'][number], 'status' | 'outcome' | 'startedAt' | 'completedAt'> & {
    ownWorkflow: string | null;
  })[];
}

function measuredBy(packKey: string, { runs, merged, answers }: ReadItem): MeasuredItem {
  return {
    merged,
    answers,
    runs: runs.map(({ pack, status, outcome, startedAt, completedAt }) => ({
      ownWorkflow: workflowInPack(pack, packKey),
      status,
      outcome,
      startedAt,
      completedAt,
    })),
  };
}

function runMatches(
  run: MeasuredItem['runs'][number],
  filter: ItemMetricRunFilter | undefined
): boolean {
  if (filter === undefined) return true;
  return (
    (filter.workflow === undefined ||
      (run.ownWorkflow !== null && filter.workflow.includes(run.ownWorkflow))) &&
    (filter.status === undefined || filter.status.includes(run.status)) &&
    (filter.outcome === undefined || (run.outcome !== null && filter.outcome.includes(run.outcome)))
  );
}

function itemMatches(read: MeasuredItem, condition: ItemMetricCondition | undefined): boolean {
  if (condition === undefined) return true;
  const last = read.runs.at(-1);
  return (
    (condition.merged === undefined || condition.merged === (read.merged !== null)) &&
    (condition.has_run === undefined ||
      read.runs.some(run => runMatches(run, condition.has_run))) &&
    (condition.last_run === undefined ||
      (last !== undefined && runMatches(last, condition.last_run)))
  );
}

function timeOf(read: MeasuredItem, point: ItemMetricTimePoint): number | null {
  if (point === 'merged') return read.merged === null ? null : Date.parse(read.merged.at);
  const runs = read.runs.filter(run => runMatches(run, point.of));
  const run = point.run === 'first' ? runs[0] : runs.at(-1);
  const at = point.at === 'started' ? run?.startedAt : run?.completedAt;
  return at === undefined || at === null ? null : Date.parse(at);
}

function perItemCount(
  read: MeasuredItem,
  definition: Extract<ItemMetricDefinition, { op: 'count' }>
): number {
  if (definition.of === 'runs')
    return read.runs.filter(run => runMatches(run, definition.runs)).length;
  return read.answers.filter(
    answer => definition.kinds === undefined || definition.kinds.includes(answer.kind)
  ).length;
}

const mean = (sum: number, n: number): number | null => (n === 0 ? null : sum / n);

function figures(definition: ItemMetricDefinition, population: MeasuredItem[]): ItemMetricFigures {
  if (definition.op === 'share') {
    const numerator = population.filter(read => itemMatches(read, definition.where)).length;
    return {
      op: 'share',
      value: mean(numerator, population.length),
      numerator,
      denominator: population.length,
    };
  }
  if (definition.op === 'count') {
    const total = population.reduce((sum, read) => sum + perItemCount(read, definition), 0);
    return { op: 'count', value: mean(total, population.length), total, n: population.length };
  }
  const hours = population.flatMap(read => {
    const from = timeOf(read, definition.from);
    const to = timeOf(read, definition.to);
    return from === null || to === null ? [] : [(to - from) / HOUR_MS];
  });
  return {
    op: 'duration',
    value: mean(
      hours.reduce((sum, value) => sum + value, 0),
      hours.length
    ),
    unit: 'hours',
    n: hours.length,
    missing: population.length - hours.length,
  };
}

function groupOf(read: MeasuredItem, groupBy: NonNullable<ItemMetricDefinition['group_by']>) {
  if (groupBy === 'first_run.workflow') return read.runs[0]?.ownWorkflow ?? null;
  const last = read.runs.at(-1);
  return (groupBy === 'last_run.workflow' ? last?.ownWorkflow : last?.outcome) ?? null;
}

/**
 * Evaluate each definition of the pack with `packKey` (`WorkflowPack.key`) over `reads`: the
 * population is the reads that match `items`.
 */
export function evaluateItemMetrics(
  definitions: readonly ItemMetricDefinition[],
  reads: readonly ReadItem[],
  packKey: string
): ItemMetricResult[] {
  const measured = reads.map(read => measuredBy(packKey, read));
  return definitions.map(definition => {
    const population = measured.filter(read => itemMatches(read, definition.items));
    const result: ItemMetricResult = { name: definition.name, ...figures(definition, population) };
    const groupBy = definition.group_by;
    if (groupBy === undefined) return result;
    const groups = new Map<string | null, MeasuredItem[]>();
    for (const read of population) {
      const key = groupOf(read, groupBy);
      const group = groups.get(key);
      if (group === undefined) groups.set(key, [read]);
      else group.push(read);
    }
    const keys = [...groups.keys()].sort((a, b) =>
      a === null ? 1 : b === null ? -1 : a.localeCompare(b)
    );
    return {
      ...result,
      groups: keys.map(group => ({ group, ...figures(definition, groups.get(group) ?? []) })),
    };
  });
}

/**
 * Every pack's item metrics under `roots`, over every item of the project with a run in
 * the window, with no cap.
 */
export async function reportItemMetrics(
  source: ItemWindowSource,
  roots: LiveWorkflowSourceRoots,
  projectKey: string,
  window: Pick<ItemWindowQuery, 'since' | 'until'>,
  options: { name?: string; now?: Date } = {}
): Promise<ItemMetricsReport> {
  const listing = await discoverItemMetrics(roots);
  const { window: resolved, items } = await readWindowRecords(
    source,
    projectKey,
    window,
    options.now
  );
  return {
    project: projectKey,
    window: resolved,
    items: items.length,
    degraded_items: items.filter(read => read.degraded.length > 0).map(read => read.item.key),
    packs: listing.packs.map(({ pack, key, source: from, metrics }) => ({
      pack,
      source: from,
      metrics: evaluateItemMetrics(
        metrics.filter(metric => options.name === undefined || metric.name === options.name),
        items,
        key
      ),
    })),
    errors: listing.errors,
  };
}
