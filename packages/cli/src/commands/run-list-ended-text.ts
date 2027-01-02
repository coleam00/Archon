/** How the ended-run list (`workflow runs --since`) reads as CLI text. */
import type { runListEndedOperationEntries } from '@archon/core/operations/run-list-ended-operation';
import type { EndedRun, EndedRunList } from '@archon/workflows/run-ended-list';
import { nearbyText } from '@archon/workflows/stop-facts-text';
import type { OperationText } from './operator-operations';
import { unreadableRunLines } from './run-list-text';
import { minute, pullRequestText } from './workflow-item-text';

/** One run: what it is, how and when it ended, and in the list of failed runs, why it failed. */
function endedRunLines(run: EndedRun): string[] {
  const outcome = run.outcome === null ? '' : ` (${run.outcome})`;
  const title = run.item?.title == null ? '' : `: ${run.item.title}`;
  return [
    `${run.id}  ${run.workflow}  ${run.status}${outcome}`,
    `  ${run.completedAt === null ? `end time not recorded, started ${minute(run.startedAt)}` : `ended ${minute(run.completedAt)}`}`,
    ...(run.project === null ? [] : [`  project ${run.project.name}`]),
    ...(run.item === null ? [] : [`  item ${run.item.key}${title}`]),
    ...(run.item?.pullRequest == null
      ? []
      : [`  pull request ${pullRequestText(run.item.pullRequest)}`]),
    ...(run.parentRunId === null ? [] : [`  sub-run of ${run.parentRunId}`]),
    ...(run.reason === undefined
      ? []
      : run.reason.length === 0
        ? ['  no reason recorded']
        : run.reason.flatMap(line => line.split('\n')).map(line => `  ${line}`)),
  ];
}

/** What the list of failed runs leaves out: the runs only their own workflow can judge. */
function notJudgedLine(named: EndedRunList['namedOutcomes']): string {
  if (named.length === 0)
    return 'Not judged: runs that complete with a named outcome; none did in this time.';
  const count = named.reduce((sum, { runs }) => sum + runs, 0);
  const each = named.map(({ outcome, runs }) => `${outcome} ${String(runs)}`).join(', ');
  return `Not judged: ${String(count)} run(s) completed with a named outcome (${each}). List one with --outcome <name> in place of --failed.`;
}

/** How many of a list are shown. */
const countOf = (shown: number, total: number): string =>
  shown === total ? String(total) : `${String(shown)} of ${String(total)}`;

/** How many of each kind the list leaves out, and how to see them; nothing when it has all. */
function notShownLines(missing: Record<string, number>): string[] {
  const counts = Object.entries(missing).flatMap(([what, count]) =>
    count === 0 ? [] : [`${String(count)} ${what}`]
  );
  if (counts.length === 0) return [];
  return [
    `Not shown: ${counts.join(' and ')}. Raise --limit, or narrow the time with --since and --until.`,
  ];
}

export const RUN_LIST_ENDED_TEXT: {
  [Name in keyof typeof runListEndedOperationEntries]: OperationText<
    (typeof runListEndedOperationEntries)[Name]
  >;
} = {
  runListEnded: {
    text: async ({
      since,
      until,
      ending,
      runs,
      total,
      refusedStarts = [],
      refusedTotal = 0,
      namedOutcomes,
      degraded,
      note,
    }) => {
      const listed = runs.length + degraded.length;
      const which =
        ending.kind === 'failed'
          ? 'that failed'
          : `that completed with the named outcome '${ending.outcome}'`;
      const lines = [
        `Runs ${which}, ended since ${minute(since)}${until === undefined ? '' : ` and until ${minute(until)}`}: ${countOf(listed, total)}`,
        ...runs.flatMap(run => ['', ...endedRunLines(run)]),
        ...(refusedTotal === 0
          ? []
          : [
              '',
              `Starts refused in this time: ${countOf(refusedStarts.length, refusedTotal)}`,
              ...refusedStarts.map(start => `  ${nearbyText(start)}`),
            ]),
      ];
      const after = [
        ...unreadableRunLines(degraded),
        ...notShownLines({
          'run(s)': total - listed,
          'refused start(s)': refusedTotal - refusedStarts.length,
        }),
        ...(note === undefined ? [] : [note]),
        ...(ending.kind === 'failed' ? [notJudgedLine(namedOutcomes)] : []),
        // A name nothing completed with may be a typo of one that something did.
        ...(ending.kind === 'named' && total === 0 && namedOutcomes.length > 0
          ? [
              `Named outcomes in this time: ${namedOutcomes.map(({ outcome, runs: count }) => `${outcome} ${String(count)}`).join(', ')}`,
            ]
          : []),
      ];
      return [...lines, ...(after.length === 0 ? [] : ['', ...after])].join('\n');
    },
  },
};
