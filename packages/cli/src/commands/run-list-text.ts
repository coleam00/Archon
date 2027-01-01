/** The CLI host's part in the run list (`workflow runs`): its scope, and how it reads as text. */
import { formatAge } from '@archon/paths/duration';
import type { runListOperationEntries } from '@archon/core/operations/run-list-operation';
import type { RunSummary } from '@archon/workflows/run-summary';
import type { AttentionDegraded } from '@archon/workflows/schemas/attention-degraded';
import { activeNodeLabels } from '@archon/workflows/schemas/workflow-run-listing';
import type { ResultOf } from '@archon/core/operations/operation';
import type { WorkflowHost } from '@archon/core/workflows/host-store';
import { runsProject, scopedToCwdProject } from './cwd-project-scope';
import type { OperationCall, OperationHost, OperationTextStore } from './operator-operations';
import { pullRequestText } from './workflow-item-text';
import { listedThroughputLines, type ListedThroughputLines } from './workflow-throughput';

const SUBJECT_MAX_LENGTH = 60;

/** What the run is about: its message, cut and in quotes, or why it started, as it is. */
function subjectText({ subject, origin }: RunSummary): string {
  if (subject === null) return '';
  if (subject === origin?.text) return ` · ${subject}`;
  return ` · "${subject.length > SUBJECT_MAX_LENGTH ? `${subject.slice(0, SUBJECT_MAX_LENGTH - 1)}…` : subject}"`;
}

function activeNodesText({ activeNodes, queuedNodes }: RunSummary): string {
  if (activeNodes.length === 0) return '';
  const labels = activeNodeLabels({
    active_nodes: activeNodes,
    queued_nodes: queuedNodes.map(({ nodeId, provider }) => ({ node_id: nodeId, provider })),
  });
  return ` · active node(s): ${labels.join(', ')}`;
}

function operatorActMark({ stopRequested, operatorPause }: RunSummary): string {
  if (stopRequested !== null) return ' · stopping';
  if (operatorPause === null) return '';
  return operatorPause.state === 'paused' ? ' · paused by an operator' : ' · pause requested';
}

const outcomeText = ({ outcome }: RunSummary): string =>
  outcome === null ? '' : ` · authored outcome: ${outcome}`;

/**
 * The item column of one list: each run's item key, padded to the widest so the columns after it
 * line up; empty when no listed run is on an item.
 */
function itemColumn(runs: readonly RunSummary[]): (run: RunSummary) => string {
  const width = Math.max(0, ...runs.map(run => run.item?.key.length ?? 0));
  return run => (width === 0 ? '' : `${(run.item?.key ?? '').padEnd(width)}  `);
}

/** Each listed run on a line, under a heading with how many match. */
function runLines(runs: readonly RunSummary[], open: boolean): (run: RunSummary) => string {
  const item = itemColumn(runs);
  return run => {
    const id = run.id.slice(0, 8);
    const age = formatAge(new Date(run.startedAt));
    return open
      ? `  ${id}  ${item(run)}${run.workflow}${outcomeText(run)}  (${age})  adopt: workflow run --workflow <name> --project <project> --adopt ${run.id}`
      : `  ${id}  ${run.status.padEnd(9)}  ${item(run)}${run.workflow}${subjectText(run)}${activeNodesText(run)}${operatorActMark(run)}${outcomeText(run)}  (${age})`;
  };
}

/** The line under a run with its item's pull request; none when none is recorded. */
const pullRequestLines = ({ item }: RunSummary): string[] =>
  item?.pullRequest == null
    ? []
    : [`            pull request ${pullRequestText(item.pullRequest)}`];

/** The line that names the runs a list could not read; none when it read them all. */
export const unreadableRunLines = (degraded: readonly AttentionDegraded[]): string[] =>
  degraded.length === 0
    ? []
    : [`Could not be read: ${degraded.map(({ runId }) => runId).join(', ')}`];

async function readThroughput(
  store: OperationTextStore,
  runs: readonly RunSummary[]
): Promise<ListedThroughputLines> {
  try {
    return await listedThroughputLines(
      store,
      runs.map(run => run.id)
    );
  } catch (error) {
    throw new Error(`Failed to read workflow throughput: ${(error as Error).message}`, {
      cause: error,
    });
  }
}

type RunListOperation = (typeof runListOperationEntries)['runList'];

export async function runListText(
  { runs, total, degraded }: ResultOf<RunListOperation>,
  store: OperationTextStore,
  { input, flags }: OperationCall<RunListOperation>
): Promise<string> {
  const open = input.open === true;
  const listed = runs.length + degraded.length;
  const throughput = flags.throughput === true ? await readThroughput(store, runs) : undefined;
  // The working directory gave the list no project, and nobody asked for the whole install.
  const unscoped = input.project === undefined && input.all !== true;
  const note = unscoped && !open ? ['(not a registered project — showing all runs)'] : [];
  const none = open
    ? 'No open workflow runs — nothing ended with work on the table.'
    : 'No workflow runs found.';
  if (listed === 0) return [...note, none, ...(throughput?.after ?? [])].join('\n');
  const heading = open
    ? `Open work (${String(listed)}):`
    : `Recent runs (${String(listed)} of ${String(total)}):`;
  const line = runLines(runs, open);
  return [
    ...note,
    '',
    heading,
    '',
    ...runs.flatMap(run => [
      ...(throughput?.of(run.id) ?? []),
      line(run),
      ...pullRequestLines(run),
    ]),
    ...unreadableRunLines(degraded),
    ...(throughput?.after ?? []),
    '',
  ].join('\n');
}

export const runListHost = (
  host: WorkflowHost,
  cwd: string,
  flags: OperationCall<RunListOperation>['flags'],
  json: boolean | undefined
): OperationHost<RunListOperation> => ({
  input: async input => {
    if (flags.throughput === true && json)
      throw new Error(
        '--throughput adds to the text of the list only. For one run as JSON: `archon workflow get <id> --throughput --json`.'
      );
    return scopedToCwdProject(host, cwd, input, runsProject);
  },
  text: runListText,
});
