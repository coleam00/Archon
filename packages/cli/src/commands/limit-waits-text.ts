/** How the waits for a provider's limit (`workflow limit-waits`) read as CLI text. */
import { formatCoarseDuration } from '@archon/paths/duration';
import type { runListLimitWaitsOperationEntries } from '@archon/core/operations/run-list-limit-waits-operation';
import type { LimitWait } from '@archon/workflows/limit-waits';
import type { OperationText } from './operator-operations';
import { minute } from './workflow-item-text';

const LIMIT_TEXT: Record<NonNullable<LimitWait['limitClass']>, string> = {
  quota_exhausted: 'quota used up',
  rate_limited: 'rate limit',
};

function limitWaitLines(wait: LimitWait, since: string): string[] {
  const { run, project, item, startedAt, endedAt, provider, limitClass } = wait;
  const title = item?.title == null ? '' : `: ${item.title}`;
  const clipped = Date.parse(startedAt) < Date.parse(since) ? ' in this time' : '';
  return [
    `${run.id}  ${run.workflow}`,
    ...(project === null ? [] : [`  project ${project.name}`]),
    ...(item === null ? [] : [`  item ${item.key}${title}`]),
    `  began ${minute(startedAt)}, ${endedAt === null ? 'still waiting' : `ended ${minute(endedAt)}`}, waited ${formatCoarseDuration(wait.waitedMs)}${clipped}`,
    `  ${provider ?? 'provider not recorded'}, ${limitClass === null ? 'limit not recorded' : LIMIT_TEXT[limitClass]}`,
  ];
}

export const LIMIT_WAITS_TEXT: {
  [Name in keyof typeof runListLimitWaitsOperationEntries]: OperationText<
    (typeof runListLimitWaitsOperationEntries)[Name]
  >;
} = {
  runListLimitWaits: {
    text: async ({ since, waits, total, totalWaitedMs }) =>
      [
        `Waits for a provider's limit since ${minute(since)}: ${String(total)}, ${formatCoarseDuration(totalWaitedMs)} in total`,
        ...waits.flatMap(wait => ['', ...limitWaitLines(wait, since)]),
        ...(waits.length === total
          ? []
          : [
              '',
              `${String(total - waits.length)} more not shown: raise --limit, or give --since a later time.`,
            ]),
      ].join('\n'),
  },
};
