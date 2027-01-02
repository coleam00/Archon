/**
 * The install's `no_waker` item: the work only a waker moves while none passes, when a host
 * lists it, the commands that start a waker, and what the item says.
 */
import { NO_WAKER_REF } from './attention-item-refs';
import { runProject, type AttentionQueueItem, type CodebaseCache } from './attention-queue';
import { damagedReceiptText } from './drain-failed-items';
import { startText } from './start-commands';
import type { WorkflowRun } from './schemas/workflow-run';
import type { IWorkflowStore, WorkflowStoreKind } from './store';
import { WAKE_SCHEDULE_INSTALL_COMMAND, WAKE_WATCH_COMMAND } from './wake-schedule-commands';

/**
 * The commands that start a waker on a store of `kind`: the wake watcher job, a server's
 * scheduler, which runs on the database store only (the server refuses `store: files`), or
 * the wake watcher run by hand, which installs nothing. The one list every surface names a
 * waker from: the `no_waker` item's `wakeWith`, and an answer's or signal's continuation where
 * no waker is known to pass. Asked by a server running with `--no-wake` (`noWakeServer`), it
 * leaves `archon serve` out: that server is the install's server, and it is the one that wakes
 * no runs.
 */
export function wakerCommands(
  kind: WorkflowStoreKind,
  { noWakeServer = false }: { noWakeServer?: boolean } = {}
): string[] {
  return [
    WAKE_SCHEDULE_INSTALL_COMMAND,
    ...(kind === 'files' || noWakeServer ? [] : ['archon serve']),
    WAKE_WATCH_COMMAND,
  ];
}

/** `wakerCommands`' list in a sentence, saying of the watch run by hand how long it lasts. */
export function wakerCommandsText(commands: readonly string[]): string {
  return new Intl.ListFormat('en', { type: 'disjunction' }).format(
    commands.map(command =>
      command === WAKE_WATCH_COMMAND
        ? `${command} (installs nothing and lasts as long as its process)`
        : command
    )
  );
}

/**
 * That this install provably has no waker that can pass, as a host judges it from the
 * records wakers write: `lastPass` is when the gone watch or server last recorded a pass, or
 * null when no watch or server record exists.
 */
export interface WakerAbsence {
  lastPass: string | null;
}

/** What a host supplies for the `no_waker` item. */
export interface NoWakerSource {
  /** Undefined while a waker may still pass, which lists nothing. */
  absence(now: Date): Promise<WakerAbsence | undefined>;
  /** Every due continuation a wake pass would take, in its order: the pass's own rule. */
  due(now: Date): Promise<WorkflowRun[]>;
  /**
   * Every finished run with questions a wake pass would expire, by the pass's own rule; `run` is
   * null once it was deleted.
   */
  dueQuestions(now: Date): Promise<
    readonly (Omit<NoWakerQueueItem['questions'][number], 'project'> & {
      run: WorkflowRun | null;
    })[]
  >;
  /**
   * Whether a process that watches events runs now. It reads the event rules, starts the
   * clock and attention rules and drains the waiting starts without being a waker, as a server started with `--no-wake` does.
   */
  eventsWatched(now: Date): Promise<boolean>;
  /** The event rules a watcher would read, and the clock and attention rules it would start. Read only once none runs, as `starts` is. */
  rules(): Promise<NoWakerQueueItem['rules']>;
  /** The starts that wait for a drain nothing running makes. */
  starts(): Promise<NoWakerQueueItem['starts']>;
  /**
   * The commands that start a waker, as this host names them (`wakerCommands` for its store
   * and host). Read only once no waker passes.
   */
  wakeWith(): Promise<string[]>;
}

/** What waits on this install for a waker while none passes, as one queue item. */
export type NoWakerQueueItem = Extract<AttentionQueueItem, { kind: 'no_waker' }>;

/**
 * The due continuations no waker resumes, the questions none expires, the event, clock and attention rules nothing runs and the starts
 * nothing drains, as the install's one queue item, for `AttentionQueueSource.itemsWithoutRun`; none when
 * all are empty. Due is every continuation and question a wake pass would take, by the pass's own
 * rules (`NoWakerSource.due`, `dueQuestions`), so the two cannot disagree. Everything is read only once no waker
 * passes. Once a waker passes, or none of it waits any more, the next read lists nothing.
 */
export async function noWakerItems(
  store: Pick<IWorkflowStore, 'getProjectIdentity'>,
  source: NoWakerSource,
  now = new Date()
): Promise<NoWakerQueueItem[]> {
  const absent = await source.absence(now);
  if (absent === undefined) return [];
  const codebases: CodebaseCache = new Map();
  const continuations: NoWakerQueueItem['continuations'] = [];
  for (const run of await source.due(now))
    continuations.push({
      runId: run.id,
      workflow: run.workflow_name,
      project: await runProject({ store }, run, codebases),
    });
  const questions: NoWakerQueueItem['questions'] = [];
  for (const { run, ...due } of await source.dueQuestions(now))
    questions.push({
      ...due,
      project: run === null ? null : await runProject({ store }, run, codebases),
    });
  const watched = await source.eventsWatched(now);
  const rules = watched ? [] : await source.rules();
  const starts = watched ? [] : await source.starts();
  if (continuations.length + questions.length + rules.length + starts.length === 0) return [];
  return [
    {
      kind: 'no_waker',
      ref: NO_WAKER_REF,
      project: null,
      priority: false,
      revision: 1,
      labels: {},
      pausedAt: null,
      continuations,
      questions,
      rules,
      starts,
      lastPass: absent.lastPass,
      wakeWith: await source.wakeWith(),
    },
  ];
}

/** A sentence about `entries` and each of them under it; nothing when there are none. */
function listedUnder(entries: readonly string[], one: string, many: string): string[] {
  if (entries.length === 0) return [];
  const count = entries.length;
  return [`${String(count)} ${count === 1 ? one : many}:`, ...entries.map(entry => `  ${entry}`)];
}

/** What waits for a waker while none passes, each entry named, and the commands that start one. */
export function noWakerLines(item: NoWakerQueueItem): string[] {
  return [
    ...listedUnder(
      item.continuations.map(
        ({ runId, workflow, project }) =>
          `${runId}  ${workflow}  ${project?.name ?? '(no project)'}`
      ),
      'continuation is due, and no waker on this install passes',
      'continuations are due, and no waker on this install passes'
    ),
    ...listedUnder(
      item.questions.map(
        ({ runId, workflow, project, asks, deadline }) =>
          `${runId}  ${workflow}  ${project?.name ?? '(no project)'}  ${String(asks)} since ${deadline}`
      ),
      'finished run has questions past their deadline, and no waker on this install expires them',
      'finished runs have questions past their deadline, and no waker on this install expires them'
    ),
    ...listedUnder(
      item.rules.map(
        ({ sourceInstanceId, bindingId }) => `${bindingId}  (source ${sourceInstanceId})`
      ),
      'event, clock or attention rule starts nothing, because no waker runs on this install',
      'event, clock or attention rules start nothing, because no waker runs on this install'
    ),
    ...listedUnder(
      item.starts.map(start => {
        switch (start.kind) {
          case 'trigger':
            return `${start.workflow ?? '(workflow does not read)'}  ${startText(start)}`;
          case 'queued':
            return `${startText({ startId: start.requestId })}  on ${start.resource}`;
          case 'damaged_receipt':
            return damagedReceiptText(start.document);
        }
      }),
      'start waits for a drain, and nothing running drains it',
      'starts wait for a drain, and nothing running drains them'
    ),
    `start a waker: ${wakerCommandsText(item.wakeWith)}`,
  ];
}
