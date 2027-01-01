/** How `archon event list` reads as CLI text. The command itself is the operator table's. */
import type { eventOperationEntries } from '@archon/core/operations/event-operations';
import type {
  EventsRead,
  ListedAttentionRule,
  ListedClockRule,
  ListedEventBinding,
} from '@archon/core/workflows/events-read';
import { inspectStartCommand } from '@archon/workflows/start-commands';
import type { TriggerFileReport } from '@archon/workflows/schemas/run-metadata';
import type { OperationText } from './operator-operations';

/** How a binding's events arrive, in words. */
function servedText({ described, observed, everySeconds, delivered, reason }: ListedEventBinding) {
  if (!described) return reason ?? 'not described';
  const ways = [
    ...(observed ? [`observed every ${String(everySeconds)}s`] : []),
    ...(delivered ? ['started by a delivery to archon serve'] : []),
  ];
  return `${ways.join(' and ') || 'nothing starts it'}${reason === null ? '' : ` (${reason})`}`;
}

/** What a binding cannot expect of a watcher's webhook address, so that nobody waits for it. */
const ADDRESS_LINES = {
  all: [],
  some: ['    the webhook address takes only its events that a read covers'],
  none: ['    the webhook address does not take its events'],
} satisfies Record<NonNullable<ListedEventBinding['addressTakes']>, string[]>;

/** Where a watcher takes signed deliveries, or why it does not. */
const addressLines = ({ webhookAddress }: EventsRead['watchers'][number]): string[] => [
  ...(webhookAddress?.url === undefined
    ? []
    : [`    webhook address: listens on ${webhookAddress.url}`]),
  ...(webhookAddress?.problem === undefined
    ? []
    : [
        `    webhook address: ${webhookAddress.problem.reason}`,
        `      fix: ${webhookAddress.problem.fix}`,
      ]),
];

/** Who may start a binding by adding its label. */
const labellersText = (labellers: string[] | null): string =>
  labellers === null
    ? 'anyone'
    : labellers.join(', ') || 'nobody: its limits have no login in common';

function bindingLines(binding: ListedEventBinding): string[] {
  const { bindingId, workflow, event, repo, labels, settings, lastRead, lastFailure, fault } =
    binding;
  const chosen = [
    ...(settings.label === undefined ? [] : [`label ${settings.label}`]),
    ...(settings.labellers === undefined ? [] : [`labellers ${settings.labellers.join(', ')}`]),
  ];
  const on = [event, repo && `on ${repo.host}/${repo.path}`].filter(Boolean).join(' ');
  return [
    `  ${bindingId} (${binding.sourceInstanceId})${workflow === null ? '' : ` starts ${workflow}`}${on === '' ? '' : `: ${on}`}`,
    ...labels.map(
      ({ label, labellers }) => `    label ${label}, added by ${labellersText(labellers)}`
    ),
    `    ${servedText(binding)}`,
    ...(binding.addressTakes === null ? [] : ADDRESS_LINES[binding.addressTakes]),
    ...(binding.described && !binding.observed
      ? []
      : [`    ${lastRead === null ? 'not read yet' : `last read ${lastRead}`}`]),
    ...(lastFailure === null ? [] : [`    last failure ${lastFailure.at}: ${lastFailure.error}`]),
    ...(chosen.length === 0 ? [] : [`    set: ${chosen.join('; ')}`]),
    ...(fault === null ? [] : [`    does not load: ${fault.reason}`, `    fix: ${fault.fix}`]),
    `    file: ${binding.file}`,
  ];
}

function lastTimeText({
  standing,
  recordedAt,
  startId,
  receiptId,
}: ListedClockRule['last']): string {
  if (standing === 'before_rule')
    return 'before the rule was added or changed, so it starts nothing';
  if (standing === 'owed') return 'not started';
  return recordedAt === null || receiptId === null
    ? 'started by hand'
    : `start recorded ${recordedAt} (${inspectStartCommand({ startId, receiptId })})`;
}

const clockLines = ({ bindingId, workflow, timeZone, next, last, file }: ListedClockRule) => [
  `  ${bindingId} starts ${workflow} at a clock time (${timeZone}):`,
  `    next ${next}`,
  `    last ${last.scheduledFor}: ${lastTimeText(last)}`,
  `    file: ${file}`,
];

const attentionLines = ({
  bindingId,
  workflow,
  minIntervalSeconds,
  last,
  waiting,
  file,
}: ListedAttentionRule) => [
  `  ${bindingId} starts ${workflow} when something new needs someone, at most once every ${String(minIntervalSeconds)}s:`,
  `    ${last === null ? 'not started yet' : `last start recorded ${last.recordedAt} (${inspectStartCommand(last)})`}`,
  `    ${String(waiting)} open ${waiting === 1 ? 'entry waits' : 'entries wait'}, not counting any the last start was told of`,
  `    file: ${file}`,
];

/** Lines under their heading, or nothing. */
const headed = (heading: string, lines: readonly string[]): string[] =>
  lines.length === 0 ? [] : [heading, ...lines];

const reportLines = (heading: string, reports: readonly TriggerFileReport[]): string[] =>
  headed(
    heading,
    reports.flatMap(({ reason, fix }) => [`  ${reason}`, `    fix: ${fix}`])
  );

export function eventsText(read: EventsRead): string {
  const { sources, projects, watchers, faults, oldSources, olderWakers } = read;
  return [
    // A source file that does not read is among the faults, and is not a missing one.
    ...(sources.length + faults.length === 0
      ? [
          `No event source is configured in ${read.directory}. Add one: archon event source add <file>`,
        ]
      : headed(
          'Sources:',
          sources.map(
            ({ sourceInstanceId, module, everySeconds, loaded, file }) =>
              `  ${sourceInstanceId}: ${module}, ${everySeconds === null ? 'does not observe' : `polled every ${String(everySeconds)}s`}${loaded ? '' : ', does not load as it is'} (${file})`
          )
        )),
    ...projects.flatMap(({ project, events, clocks, attention, fires }) => [
      ...headed(`${project?.name ?? 'No registered project'}:`, [
        ...events.filter(({ cwd }) => cwd !== null).flatMap(bindingLines),
        ...clocks.flatMap(clockLines),
        ...attention.flatMap(attentionLines),
        ...fires.flatMap(({ bindingId, workflow, command }) => [
          `  ${bindingId} starts ${workflow} when fired:`,
          `    ${command}`,
        ]),
      ]),
      ...headed(
        'Project not known, because these do not load or are not described:',
        events.filter(({ cwd }) => cwd === null).flatMap(bindingLines)
      ),
    ]),
    ...(watchers.length === 0
      ? ['No watcher has recorded a pass: archon workflow wake schedule install, or archon serve']
      : [
          'Watchers:',
          ...watchers.flatMap(watcher => [
            `  ${watcher.name}: ${watcher.standing}, last pass ${watcher.at}`,
            ...(watcher.standing === 'ended'
              ? []
              : [...addressLines(watcher), ...watcher.differences.map(line => `    ${line}`)]),
          ]),
        ]),
    ...olderWakers.map(
      ({ pid }) => `  a waker (pid ${String(pid)}) runs an older Archon, which reads none of these`
    ),
    ...reportLines('Files that do not load:', faults),
    ...reportLines('Old sources file:', oldSources),
  ].join('\n');
}

type EventEntries = typeof eventOperationEntries;

export const EVENT_OPERATION_TEXT: {
  [Name in keyof EventEntries]: OperationText<EventEntries[Name]>;
} = { eventList: { text: async read => eventsText(read) } };
