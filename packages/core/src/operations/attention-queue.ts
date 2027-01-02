/**
 * Host wiring for the attention queue (`@archon/workflows/attention-queue`): the branch
 * lookup it reads from isolation records, and the project a query is scoped to.
 */
import { InvalidCodebaseDefaultCwdError } from '../utils/codebase-path';
import type { LimitBindingsReader } from '@archon/workflows/start-limit';
import {
  type AttentionQueueSource,
  type RefusedStartQueueItem,
  type StoppedQueueItem,
} from '@archon/workflows/attention-queue';
import type { AttentionScope, ItemAttentionScope } from '@archon/workflows/attention-scope';
import { stopCause } from '@archon/workflows/attention-text';
import {
  isAttentionDegraded,
  type AttentionRead,
} from '@archon/workflows/schemas/attention-degraded';
import type { AttentionWatchHost } from '@archon/workflows/attention-watch';
import { waitedOnElsewhere, type OwnerObserver } from '@archon/workflows/owner-observation';
import { projectRefForIdentity, type ProjectRef } from '@archon/workflows/project-ref';
// Type-only: answer-continuation imports this file at runtime.
import type { HostWaking } from './answer-continuation';
import {
  noWakerItems,
  wakerCommands,
  type NoWakerQueueItem,
} from '@archon/workflows/no-waker-item';
import {
  overdueClockItems,
  type OverdueClockQueueItem,
} from '@archon/workflows/overdue-clock-item';
import {
  wakeJobFailingItems,
  type WakeJobFailingQueueItem,
} from '@archon/workflows/wake-job-failing-item';
import {
  overdueWaitItems,
  type WaitItemStore,
  openAskItems,
  type AskItemStore,
  stoppedItems,
  runFailedItems,
  type RunFailedItemStore,
  type StoppedItemStore,
  preparationLostItems,
  type PreparingItemStore,
  refusedStartItems,
  type RefusedStartItemStore,
  unreadableStartItems,
  usageLimitedStartItems,
  type UnreadableStartItemStore,
  type UsageLimitedStartItemStore,
  eventSourcesItems,
  unreadTriggerFilesItems,
} from '@archon/workflows/queue-items-without-run';
import {
  undrainedStartItems,
  type UndrainedStartItemStore,
} from '@archon/workflows/undrained-start-items';
import { unmetHoldItems, type UnmetHoldItemStore } from '@archon/workflows/unmet-hold-items';
import {
  drainFailedItems,
  waitingStartsByHost,
  type WaitingStart,
  type WaitingStartStore,
} from '@archon/workflows/drain-failed-items';
import {
  containerLeakedItems,
  type ContainerLeakedItemStore,
} from '@archon/workflows/container-leaked-item';
import { processesLeftItems } from '@archon/workflows/processes-left-item';
import { readContainerTeardownFailure } from '@archon/isolation/container-metadata';
import type { TriggerFileReport } from '@archon/workflows/schemas/run-metadata';
import type { Codebase } from '../schemas/codebase';
import { resolveProjectReference } from '../services/project-reference';
import { readLeftovers, type LeftoverStore } from '../services/leftover-processes';
import {
  observeRunOwner,
  observeStartExecutor,
  type RunExecutorReadStore,
} from '../services/run-attention-watch';
import {
  awaitingExecution,
  type AwaitingExecution,
  type StartExecutorObserver,
} from '@archon/workflows/resource-start-store';
import type { WorkflowItem, WorkflowRun } from '@archon/workflows/schemas/workflow-run';
import type { IWorkflowStore } from '@archon/workflows/store';
import type { IWorkflowHostStore } from '../workflows/host-store';
import { overdueClockRules } from '../workflows/clock-rules';
import {
  boundEnd,
  getTriggersPath,
  readOnBindings,
  readWatchedBindings,
  type WatchedBindings,
} from '../workflows/trigger-files';
import { readObservedRules } from '../workflows/event-files';
import { eventWatcherStanding, readEventWatchers } from '../workflows/event-watchers';
import { eventSourceReports } from '../workflows/events-read';
import { listLiveRuns, type HeldStartsReader } from '../workflows/live-runs';
import { knownDrainedHosts } from '../workflows/trigger-host';
import { wakeJobFailure, wakerStanding } from '../workflows/wake-last-pass';
import { eligibleDueContinuations } from '../workflows/continuation-eligibility';

/** What a host's queue source reads from the store. */
type QueueStore = AttentionQueueSource['store'] &
  AskItemStore &
  WaitItemStore &
  StoppedItemStore &
  RunFailedItemStore &
  PreparingItemStore &
  RefusedStartItemStore &
  UnreadableStartItemStore &
  UndrainedStartItemStore &
  UnmetHoldItemStore &
  WaitingStartStore &
  UsageLimitedStartItemStore &
  ContainerLeakedItemStore &
  LeftoverStore &
  OverdueClockStore &
  Pick<
    IWorkflowStore,
    'listUnfinishedRuns' | 'getResourceStartRequest' | 'findChildRuns' | 'listFailedHostDrains'
  >;

type QueueIsolation = Pick<
  IWorkflowHostStore['isolation'],
  'findLatestByCodebaseAndWorkingPath' | 'listActive'
>;

/** A host's queue source: the queue's, keeping the store's type, with what item reads add. */
type HostQueueSource<Store> = AttentionQueueSource & {
  store: Store;
  startExecutor: StartExecutorObserver;
  limitBindings: LimitBindingsReader;
};

/** The item `scope` reads the queue for, or undefined when it reads for no one item. */
const scopedItem = (
  scope: AttentionScope | ItemAttentionScope | undefined
): WorkflowItem | undefined => (scope !== undefined && 'item' in scope ? scope.item : undefined);

/**
 * The queue's source on a host, keeping the store's type so a reader that needs more of
 * the store (`readItem`) takes the same source. A run's branch is the newest isolation record for its
 * checkout path; a paused run holds that path, so no later checkout can have taken it.
 * The items no run holds come from the readers in `queue-items-without-run.ts`. A running or paused run's owner is observed by the rule
 * `workflow wait` uses (`observeRunOwner`), and a pending admitted start's executor by
 * `observeStartExecutor`, so the queue lists every run whose owner is provably gone and an
 * item read tells a start that is starting from one nobody runs; observing never changes
 * the run.
 */
export function attentionQueueSource<Store extends QueueStore>(
  store: Store,
  isolation: QueueIsolation
): HostQueueSource<Store> {
  return {
    store,
    itemsWithoutRun: async (scope, reads) => {
      const item = scopedItem(scope);
      // One read of the failed drains: an unreadable start carries its host's, and
      // `drainFailedItems` lists only the hosts no such item carries.
      const failedDrains = await store.listFailedHostDrains();
      const unreadable = await unreadableStartItems(store, failedDrains, item?.id);
      // A refused start shows on its item's stop while one is listed.
      const { stops, refused } = foldRefusedStartsOntoStops(
        await stoppedItems(store, scope),
        await refusedStartItems(store, item?.key)
      );
      const drained = await knownDrainedHosts(store);
      // Each kind here can name an item, so with an item's scope each is read for it alone.
      const onItems = [
        ...(await openAskItems(store, item?.id)),
        ...(await overdueWaitItems(store, item?.id)),
        ...stops,
        ...(await runFailedItems(store, scope)),
        ...refused,
        ...(await preparationLostItems(store, reads?.preparing, item?.key)),
        ...unreadable,
        // While the trigger files cannot be listed, any other host may be one they name.
        ...(drained.complete ? await undrainedStartItems(store, drained.hostIds, item?.id) : []),
        ...(await unmetHoldItems(store, item?.id)),
        ...(await usageLimitedStartItems(store, item?.id)),
      ];
      if (item !== undefined) return onItems;
      // None of these ever names an item.
      return [
        ...onItems,
        ...(await drainFailedItems(store, failedDrains, unreadable)),
        ...unreadTriggerFilesItems(await unreadTriggerFiles()),
        ...(await installOverdueClockItems(store)),
        ...eventSourcesItems(await eventSourceReports()),
        ...(await containerLeakedItems(
          store,
          (await isolation.listActive()).flatMap(row => readContainerTeardownFailure(row) ?? [])
        )),
        ...(await processesLeftItems(store, await readLeftovers(store))),
      ];
    },
    branchOf: async run =>
      run.codebase_id === null || run.working_path === null
        ? null
        : ((
            await isolation.findLatestByCodebaseAndWorkingPath(
              run.codebase_id,
              run.working_path,
              new Date()
            )
          )?.branch_name ?? null),
    ownerLost: hostOwnerObserver(store),
    startExecutor: { observe: run => observeStartExecutor(store, run) },
    // A trigger file that does not read names no limit; the unread_trigger_files item reports it.
    limitBindings: async () =>
      (await readOnBindings(getTriggersPath())).bindings.flatMap(file => {
        const { limit, bindingId, launch } = file.binding;
        if (limit === undefined) return [];
        const end = boundEnd(file);
        return [
          {
            limit: limit.name,
            bindingId,
            workflow: launch.workflowName,
            runEnded: end && { workflowName: end.workflowName, outcome: end.outcome },
          },
        ];
      }),
  };
}

/**
 * Where each refused start shows, so that one refusal is one entry: the one decision, over the two
 * finished lists, every hold applied. One that a listed stop on its item records is shown there
 * already, so it leaves the list. Any other moves onto its item's listed stop (`refusedStarts`),
 * whatever its reason or cause, since the item is one decision, or stays its own entry while no stop
 * of its item is listed. What closes the stop does not clear the start: its lines say what does
 * (`refusalClearsText`). When an item lists several stops (a failure stays listed until a later step
 * completes), a refusal none of them records goes on the newest. Joins on ids.
 */
function foldRefusedStartsOntoStops(
  stops: readonly AttentionRead<StoppedQueueItem>[],
  refused: readonly RefusedStartQueueItem[]
): { stops: AttentionRead<StoppedQueueItem>[]; refused: RefusedStartQueueItem[] } {
  const folded = [...stops];
  // Stops are listed by start, so the last on an item is its newest.
  const stopAt = new Map<string, number>();
  folded.forEach((stop, index) => {
    if (!isAttentionDegraded(stop) && stop.item !== undefined) stopAt.set(stop.item.id, index);
  });
  const kept: RefusedStartQueueItem[] = [];
  for (const entry of refused) {
    if (
      stops.some(
        stop =>
          !isAttentionDegraded(stop) &&
          stop.item?.key === entry.start.itemKey &&
          recordsRefusal(stop, entry.start)
      )
    )
      continue;
    const at = entry.item === undefined ? undefined : stopAt.get(entry.item.id);
    const stop = at === undefined ? undefined : folded[at];
    if (at === undefined || stop === undefined || isAttentionDegraded(stop)) {
      kept.push(entry);
      continue;
    }
    const withStart = {
      ...stop,
      refusedStarts: [...(stop.refusedStarts ?? []), entry.start],
      // A stop dates from its latest refusal, as a refusal it records does.
      pausedAt: laterTime(stop.pausedAt, entry.pausedAt),
    };
    folded[at] = { ...withStart, cause: stopCause(withStart) };
  }
  return { stops: folded, refused: kept };
}

/**
 * Whether stop `stop` records refused start `start` of its own item: as a refused start, or as its
 * limit. A limit an older binary recorded names no receipt, only its binding.
 */
export function recordsRefusal(
  { limit, refused = [] }: Pick<StoppedQueueItem, 'limit' | 'refused'>,
  { receiptId, bindingId }: RefusedStartQueueItem['start']
): boolean {
  return (
    refused.some(entry => entry.receiptId === receiptId && entry.bindingId === bindingId) ||
    (limit?.bindingId === bindingId &&
      (limit.receiptId === undefined || limit.receiptId === receiptId))
  );
}

const laterTime = (a: string | null, b: string | null): string | null =>
  a === null || (b !== null && Date.parse(b) > Date.parse(a)) ? b : a;

/**
 * The admitted start behind pending run `run` whose execution has not begun, as this process
 * observes it, or null (`awaitingExecution`).
 */
export async function readAwaitingExecution(
  store: Pick<IWorkflowStore, 'getResourceStartRequest'> & RunExecutorReadStore,
  run: WorkflowRun
): Promise<AwaitingExecution | null> {
  return awaitingExecution(await store.getResourceStartRequest(run.id), run, {
    observe: pending => observeStartExecutor(store, pending),
  });
}

/**
 * What this process observes about each unfinished run's owner, for the queue's `owner_lost`
 * and `owner_elsewhere` items and the host's attention observer (`services/attention-observer.ts`).
 */
export function hostOwnerObserver(
  store: Pick<IWorkflowStore, 'listUnfinishedRuns' | 'getResourceStartRequest'> &
    RunExecutorReadStore
): OwnerObserver {
  return {
    runs: runIds => store.listUnfinishedRuns(runIds),
    observe: run => observeRunOwner(store, run),
    awaitingExecution: run => readAwaitingExecution(store, run),
    elsewhere: (run, now) => waitedOnElsewhere(store, run, now),
  };
}

/**
 * The install's trigger files with `on`, `clock` or `attention` that do not read, for its `unread_trigger_files`
 * item. A triggers directory that cannot be listed is itself the one entry: every run end
 * fails on it, and the rest of the queue still reads.
 */
export async function unreadTriggerFiles(): Promise<TriggerFileReport[]> {
  const directory = getTriggersPath();
  try {
    return [await readOnBindings(directory), await readWatchedBindings(directory)]
      .flatMap(({ unread }) => unread)
      .map(({ file, reason, fix }) => ({ file, reason, fix }));
  } catch (error) {
    return [
      {
        file: directory,
        reason: `The triggers directory ${directory} cannot be listed: ${(error as Error).message}`,
        fix: `make ${directory} a directory this install can read`,
      },
    ];
  }
}

/**
 * The clock and attention rules that read; none when the directory cannot be listed, which
 * `unreadTriggerFiles` lists.
 */
const watchedFiles = (): Promise<WatchedBindings> =>
  readWatchedBindings(getTriggersPath()).catch(() => ({ clock: [], attention: [], unread: [] }));

/** Whether a process that watches events runs on this install; it starts clock and attention rules too. */
const eventsWatched = async (now: Date): Promise<boolean> =>
  (await readEventWatchers()).some(
    ({ watcher }) => eventWatcherStanding(watcher, now) === 'running'
  );

/** What the install's `overdue_clock` item reads from the store. */
type OverdueClockStore = Parameters<typeof overdueClockRules>[0];

/**
 * The install's `overdue_clock` item: the clock times that passed and have no start
 * (`overdueClockRules`). Its commands leave no `--no-wake` server out, as `no_waker` does: such a
 * server starts clock times.
 */
export async function installOverdueClockItems(
  store: OverdueClockStore,
  now = new Date()
): Promise<OverdueClockQueueItem[]> {
  const overdue = await overdueClockRules(store, (await watchedFiles()).clock, now);
  return overdueClockItems(
    overdue.map(({ file: { file, sourceInstanceId, binding, clock }, last }) => ({
      bindingId: binding.bindingId,
      sourceInstanceId,
      file,
      workflow: binding.launch.workflowName,
      hostId: binding.hostId,
      scheduledFor: last.scheduledFor,
      timeZone: clock.timeZone,
    })),
    {
      watched: () => eventsWatched(now),
      startWith: () => installWakerCommands('wakes_none'),
    }
  );
}

/**
 * The queue every operator surface lists and reads through: the CLI's attention list and the
 * operator table's deps on the CLI and the server, which the chat agent's operation tools run
 * over too. It is {@link attentionQueueSource} with the install's `no_waker` and
 * `wake_job_failing` items among the items no run holds (`installNoWakerItems`,
 * `installWakeJobFailingItems`). So a ref one surface lists, every other reads. The attention
 * stream (`--watch`) reads `attentionQueueSource` and carries neither.
 * The `no_waker` item names wakers as `hostWaking` does, the same list an answer on this host reports.
 */
export function operatorAttentionQueue<Store extends QueueStore & NoWakerStore>(
  store: Store,
  isolation: QueueIsolation,
  hostWaking: HostWaking
): HostQueueSource<Store> {
  const source = attentionQueueSource(store, isolation);
  const { itemsWithoutRun } = source;
  return {
    ...source,
    itemsWithoutRun: async (scope, reads) => [
      ...((await itemsWithoutRun?.(scope, reads)) ?? []),
      // They name no item, so an item's scope leaves them out.
      ...(scopedItem(scope) === undefined
        ? [
            ...(await installNoWakerItems(store, hostWaking)),
            ...(await installWakeJobFailingItems()),
          ]
        : []),
    ],
  };
}

/**
 * The install's `wake_job_failing` item, when its wake job keeps failing (`wakeJobFailure`),
 * whether or not any work waits: the operator installed the job.
 */
export async function installWakeJobFailingItems(
  now = new Date()
): Promise<WakeJobFailingQueueItem[]> {
  return wakeJobFailingItems(await wakeJobFailure(now));
}

/** What the install's `no_waker` item reads from the store. */
type NoWakerStore = Pick<
  IWorkflowStore,
  | 'getProjectIdentity'
  | 'canBeShared'
  | 'listDueWorkflowContinuations'
  | 'listDrainableStarts'
  | 'listFailedHostDrains'
> &
  WaitingStartStore &
  HeldStartsReader['deps']['store'];

/**
 * The starts a drain of this install's hosts would move now, while nothing running makes one:
 * none while a run is live, since its end drains every one of those hosts. A queued request is
 * one only when admission says its next drain admits it (`listDrainableStarts`), so a start
 * that waits for a hold, a usage limit, the run limit, an items limit or an unfinished run, a
 * paused one included, is left out: no waker could start it. A binding start not yet prepared is
 * moved by any drain unless a hold keeps it. What `drain_failed` lists is left out, so a start is listed
 * once: each on a host whose last drain failed, and one that says why it was not prepared.
 * While the triggers directory cannot be listed, only the hosts already kept are read.
 */
async function undrainedInstallStarts(store: NoWakerStore): Promise<WaitingStart[]> {
  const failed = new Set((await store.listFailedHostDrains()).map(({ hostId }) => hostId));
  const hosts = [...(await knownDrainedHosts(store)).hostIds].filter(hostId => !failed.has(hostId));
  const waiting = [...(await waitingStartsByHost(store, hosts)).values()].flat();
  if (waiting.length === 0 || (await listLiveRuns({ deps: { store } })).live.length > 0) return [];
  const drainable = new Set(await store.listDrainableStarts());
  const bindingKey = (start: { receiptId: string; bindingId: string }): string =>
    JSON.stringify([start.receiptId, start.bindingId]);
  const held = new Set(
    (await store.listHeldStarts()).flatMap(start =>
      start.kind === 'trigger' && start.holds.length > 0 ? [bindingKey(start)] : []
    )
  );
  // A damaged receipt document is on every host; it is listed once.
  const documents = new Set<string>();
  return waiting.filter(start => {
    switch (start.kind) {
      case 'queued':
        return drainable.has(start.requestId);
      case 'trigger':
        return start.reason === null && !held.has(bindingKey(start));
      case 'damaged_receipt':
        return !documents.has(start.document) && documents.add(start.document);
    }
  });
}

/**
 * The install's `no_waker` item, when it has one: the due continuations a wake pass would
 * take, while the wakers' records prove none can pass (`wakerStanding`), and, while no process
 * that watches events runs either, the event, clock and attention rules nothing runs and the starts
 * nothing drains. The two facts differ: a server started with `--no-wake` is no waker, and yet it runs
 * the rules and drains the starts.
 */
export function installNoWakerItems(
  store: NoWakerStore,
  hostWaking: HostWaking
): Promise<NoWakerQueueItem[]> {
  return noWakerItems(store, {
    absence: async now => {
      const verdict = await wakerStanding(now);
      return verdict.standing === 'absent' ? { lastPass: verdict.lastPass } : undefined;
    },
    // Every due run, not one pass's batch, so each reader can find their own among them.
    due: now => eligibleDueContinuations(store, now, Number.MAX_SAFE_INTEGER),
    eventsWatched,
    rules: async () => {
      const { clock, attention } = await watchedFiles();
      return [
        ...(await readObservedRules()),
        ...[...clock, ...attention].map(({ file, sourceInstanceId, binding }) => ({
          sourceInstanceId,
          bindingId: binding.bindingId,
          file,
        })),
      ];
    },
    starts: () => undrainedInstallStarts(store),
    // Loaded only once no waker passes, so an ordinary read pays nothing for it.
    wakeWith: () => installWakerCommands(hostWaking),
  });
}

/**
 * The install's store kind, loaded lazily: reading it reads the install config, which an
 * ordinary queue read or answer never needs.
 */
async function installStoreKind() {
  return (await import('../config/store-selection')).loadStoreSelection();
}

/**
 * The commands that start a waker on this install, as host `hostWaking` names them
 * (`wakerCommands` for the install's store). The one place a host fact becomes commands: the
 * `no_waker` item and an answer's or signal's continuation (`runContinuation`) all read it, so
 * on one host they cannot disagree. It reads the install config, so call it only once the
 * commands are needed.
 */
export async function installWakerCommands(hostWaking: HostWaking): Promise<string[]> {
  return wakerCommands(await installStoreKind(), {
    noWakeServer: hostWaking === 'no_wake_server',
  });
}

/**
 * What the attention watch takes from a host's queue source: everything but the store. Its
 * owners are for `owner_elsewhere` alone: the stream reports a lost one through `ownerLoss`.
 */
export function watchSource(
  source: AttentionQueueSource
): Pick<AttentionWatchHost, 'branchOf' | 'itemsWithoutRun' | 'ownerElsewhere'> {
  return {
    branchOf: source.branchOf,
    ...(source.ownerLost === undefined ? {} : { ownerElsewhere: source.ownerLost }),
    ...(source.itemsWithoutRun === undefined ? {} : { itemsWithoutRun: source.itemsWithoutRun }),
  };
}

/** A project that has a codebase row: what a project spec resolves to. */
export type RegisteredProjectRef = ProjectRef & { codebaseId: string };

/**
 * The project a codebase row names, keyed the way `archon state` keys it. A row with no key of
 * its own (a stored path such as `.`) has nothing filed under it, so it refuses with its repair.
 */
export function projectRefForCodebase(codebase: Codebase): RegisteredProjectRef {
  const project = projectRefForIdentity(codebase);
  if (project === null)
    throw new InvalidCodebaseDefaultCwdError(codebase.name, codebase.default_cwd);
  return { ...project, codebaseId: codebase.id };
}

/** What a project spec names: a project, several codebases it could mean, or nothing. */
export type ProjectSpecLookup =
  | { kind: 'found'; project: RegisteredProjectRef }
  | { kind: 'ambiguous'; candidates: readonly Codebase[] }
  | { kind: 'not_found' };

/**
 * What `--project <id|name|key>` names: a registered codebase by id, then by name or by its
 * own project key (which differs from its name for a folder, `_local` or renamed project, and
 * is what Archon prints back as `--project`). Text that several codebases answer to, as a name
 * or as a key, is ambiguous rather than guessed. A key no codebase has is not found, even
 * where it is an unregistered directory's project: a mistyped key would otherwise read as a
 * project with nothing in it. Such a directory's runs show only in a read of the whole install.
 *
 * It reads the rows as stored, so a project whose stored path cannot be used still counts as a
 * match and never stops another project's lookup. A caller that uses the checkout validates it.
 */
export async function projectRefOf(
  codebases: Pick<IWorkflowHostStore['codebases'], 'listCodebaseClaims'>,
  spec: string
): Promise<ProjectSpecLookup> {
  const reference = resolveProjectReference(await codebases.listCodebaseClaims(), spec);
  return reference.kind === 'found'
    ? { kind: 'found', project: projectRefForCodebase(reference.project) }
    : reference;
}
