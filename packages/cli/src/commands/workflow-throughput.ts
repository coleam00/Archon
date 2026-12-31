import type { IWorkflowStore } from '@archon/workflows/store';
import {
  runThroughput,
  THROUGHPUT_EVENT_TYPES,
  throughputAcrossRuns,
  type RunThroughput,
  type ThroughputSummary,
} from '@archon/workflows/throughput';

export function formatThroughput(summary: ThroughputSummary): string {
  const rate = summary.effectiveTokensPerSecond;
  const parts = [rate === null ? 'unavailable' : `${rate.toFixed(2)} tok/s`];
  if (summary.nodesWithoutTokenData)
    parts.push(`${summary.nodesWithoutTokenData} nodes without token data`);
  if (summary.nodesWithoutDuration)
    parts.push(`${summary.nodesWithoutDuration} nodes without usable duration`);
  if (summary.loopNodesNotMeasured)
    parts.push(`${summary.loopNodesNotMeasured} loop nodes not measured`);
  return parts.join('; ');
}

const exclusionReasons = {
  tokens: 'without token data',
  duration: 'without usable duration',
  loop: 'loop duration may include approval pauses',
} as const;

export function printRunThroughput(report: RunThroughput | undefined): void {
  if (!report) return;
  console.log('  Effective output throughput (recorded agent executions; not decode speed):');
  console.log(`    Run: ${formatThroughput(report.summary)}`);
  console.log('    Counts refer to recorded execution attempts.');
  for (const node of report.nodes) {
    console.log(
      `    ${node.path} · loop ${JSON.stringify(node.invocation?.loopPath ?? [])} · invocation ${node.invocation?.id ?? 'not recorded'} · attempt ${node.attempt?.id ?? 'not recorded'} · ${node.provider ?? 'not recorded'}/${node.requestedModel ?? 'not recorded'}: ${node.exclusion !== null ? `unavailable (${exclusionReasons[node.exclusion]})` : `${node.effectiveTokensPerSecond.toFixed(2)} tok/s`}`
    );
  }
}

/** What the listed runs' models produced together, as lines. */
function modelThroughputLines(report: ReturnType<typeof throughputAcrossRuns>): string[] {
  return [
    `Effective output throughput across listed runs (${report.runCount} runs; recorded agent executions; not decode speed):`,
    '  Counts refer to recorded execution attempts.',
    ...report.models.map(
      model =>
        `  ${model.provider ?? 'not recorded'}/${model.requestedModel ?? 'not recorded'}: ${formatThroughput(model)}`
    ),
  ];
}

/** The lines `workflow runs --throughput` adds: one above each listed run, and those after the list. */
export interface ListedThroughputLines {
  of(runId: string): string[];
  after: string[];
}

/** Reads the recorded executions of the listed runs, 20 runs at a time. */
export async function listedThroughputLines(
  store: Pick<IWorkflowStore, 'listEventsForRuns'>,
  runIds: readonly string[]
): Promise<ListedThroughputLines> {
  const measured = new Map<string, RunThroughput>();
  for (let start = 0; start < runIds.length; start += 20) {
    if (start > 0) await new Promise<void>(resolve => setImmediate(resolve));
    const ids = runIds.slice(start, start + 20);
    const events = await store.listEventsForRuns(ids, THROUGHPUT_EVENT_TYPES, { strict: true });
    for (const id of ids) {
      try {
        measured.set(id, runThroughput(id, events.get(id) ?? []));
      } catch (error) {
        throw new Error(
          `Cannot compute throughput for run ${id}: ${error instanceof Error ? error.message : String(error)}`,
          { cause: error }
        );
      }
    }
  }
  return {
    of: runId => {
      const run = measured.get(runId);
      return run === undefined
        ? []
        : [`  ${runId.slice(0, 8)} effective throughput: ${formatThroughput(run.summary)}`];
    },
    after: modelThroughputLines(throughputAcrossRuns([...measured.values()])),
  };
}
