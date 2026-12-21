/**
 * Host wiring for the attention queue (`@archon/workflows/attention-queue`): the branch
 * lookup it reads from isolation records, and the project a query is scoped to.
 */
import { canonicalPath } from '@archon/paths/canonical-path';
import { projectKeyForCodebase } from '@archon/paths/archon-paths';
import type { LimitBindingsReader } from '@archon/workflows/start-limit';
import {
  type AttentionQueueSource,
  type RefusedStartQueueItem,
  type StoppedQueueItem,
} from '@archon/workflows/attention-queue';
import { stopCause } from '@archon/workflows/attention-text';
import {
  isAttentionDegraded,
  type AttentionRead,
} from '@archon/workflows/schemas/attention-degraded';
import type { OwnerObserver } from '@archon/workflows/owner-observation';
import { projectRef, type ProjectRef } from '@archon/workflows/project-ref';
// Type-only: answer-continuation imports this file at runtime.
import type { HostWaking } from './answer-continuation';
import {
  noWakerItems,
  wakerCommands,
  type NoWakerQueueItem,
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
  unreadTriggerFilesItems,
} from '@archon/workflows/queue-items-without-run';
import {
  undrainedStartItems,
  type UndrainedStartItemStore,
} from '@archon/workflows/undrained-start-items';
import { drainFailedItems, type DrainFailedItemStore } from '@archon/workflows/drain-failed-items';
import {
  containerLeakedItems,
  type ContainerLeakedItemStore,
} from '@archon/workflows/container-leaked-item';
import { readContainerTeardownFailure } from '@archon/isolation/container-metadata';
import type { TriggerFileReport } from '@archon/workflows/schemas/run-metadata';
import type { Codebase } from '../schemas/codebase';
import { resolveCodebaseForPath } from '../services/codebase-checkout-resolver';
import { resolveProjectReference } from '../services/project-reference';
import {
  observeRunOwner,
  observeStartExecutor,
  type RunExecutorReadStore,
} from '../services/run-attention-watch';
import {
  awaitingExecution,
  type StartExecutorObserver,
} from '@archon/workflows/resource-start-store';
import type { IWorkflowStore } from '@archon/workflows/store';
import type { IWorkflowHostStore } from '../workflows/host-store';
import { getTriggersPath, readOnBindings } from '../workflows/run-ended';
import { drainedHosts } from '../workflows/trigger-host';
import { wakerAbsence } from '../workflows/wake-last-pass';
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
  DrainFailedItemStore &
  UsageLimitedStartItemStore &
  ContainerLeakedItemStore &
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
      // One read of the failed drains: an unreadable start carries its host's, and
      // `drainFailedItems` lists only the hosts no such item carries.
      const failedDrains = await store.listFailedHostDrains();
      const unreadable = await unreadableStartItems(store, failedDrains);
      // A fire refused at an item's limit shows on that item's stop while one is listed.
      const { stops, refused } = foldLimitRefusalsOntoStops(
        await stoppedItems(store, scope),
        await refusedStartItems(store)
      );
      return [
        ...(await openAskItems(store)),
        ...(await overdueWaitItems(store)),
        ...stops,
        ...(await runFailedItems(store, scope)),
        ...refused,
        ...(await preparationLostItems(store, reads?.preparing)),
        ...unreadable,
        ...(await undrainedStartItems(store, await drainedHosts(store))),
        ...(await drainFailedItems(store, failedDrains, unreadable)),
        ...(await usageLimitedStartItems(store)),
        ...unreadTriggerFilesItems(await unreadTriggerFiles()),
        ...(await containerLeakedItems(
          store,
          (await isolation.listActive()).flatMap(row => readContainerTeardownFailure(row) ?? [])
        )),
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
      (await readOnBindings(getTriggersPath())).bindings.flatMap(file =>
        file.binding.limit === undefined
          ? []
          : [
              {
                limit: file.binding.limit.name,
                bindingId: file.binding.bindingId,
                workflow: file.binding.launch.workflowName,
                runEnded:
                  'runEnded' in file
                    ? { workflowName: file.runEnded.workflowName, outcome: file.runEnded.outcome }
                    : null,
              },
            ]
      ),
  };
}

/**
 * The listed stops and refused starts with each start refused at its item's start limit that
 * no run on the item caused (a fire, a schedule, a webhook, or a start linked from another
 * item) moved onto that item's listed stop (`refusedAtLimit`): the item is one decision, and
 * the stop already offers the step and the end that close it. A refusal a run caused is its
 * run's stop's by `refusalStopRun`, and a refused restart its run's. Both lists are final, every
 * hold applied, so a folded refusal is shown once and an unfolded one stays where it was. A
 * stop whose outcome is unknown closes only by its resume or abandon, so it takes none; any
 * other stop is listed only while its run is the item's newest step, so an item has one. Joins
 * on the item id.
 */
function foldLimitRefusalsOntoStops(
  stops: readonly AttentionRead<StoppedQueueItem>[],
  refused: readonly RefusedStartQueueItem[]
): { stops: AttentionRead<StoppedQueueItem>[]; refused: RefusedStartQueueItem[] } {
  const folded = [...stops];
  const stopAt = new Map<string, number>();
  folded.forEach((stop, index) => {
    if (
      !isAttentionDegraded(stop) &&
      stop.item !== undefined &&
      stop.failed?.outcomeUnknown === undefined
    )
      stopAt.set(stop.item.id, index);
  });
  const kept: RefusedStartQueueItem[] = [];
  for (const entry of refused) {
    const { start } = entry;
    const at =
      entry.item !== undefined &&
      start.reason === 'start_limit' &&
      start.causedBy === undefined &&
      start.restartOf === undefined
        ? stopAt.get(entry.item.id)
        : undefined;
    const stop = at === undefined ? undefined : folded[at];
    if (at === undefined || stop === undefined || isAttentionDegraded(stop)) {
      kept.push(entry);
      continue;
    }
    const withStart = {
      ...stop,
      refusedAtLimit: [...(stop.refusedAtLimit ?? []), start],
      // A stop dates from its latest refusal, as a refusal it records does.
      pausedAt: laterTime(stop.pausedAt, entry.pausedAt),
    };
    folded[at] = { ...withStart, cause: stopCause(withStart) };
  }
  return { stops: folded, refused: kept };
}

const laterTime = (a: string | null, b: string | null): string | null =>
  a === null || (b !== null && Date.parse(b) > Date.parse(a)) ? b : a;

/**
 * What this process observes about each unfinished run's owner, for the queue's `owner_lost`
 * items and the host's attention observer (`services/attention-observer.ts`).
 */
export function hostOwnerObserver(
  store: Pick<IWorkflowStore, 'listUnfinishedRuns' | 'getResourceStartRequest'> &
    RunExecutorReadStore
): OwnerObserver {
  return {
    runs: () => store.listUnfinishedRuns(),
    observe: run => observeRunOwner(store, run),
    awaitingExecution: async run =>
      awaitingExecution(await store.getResourceStartRequest(run.id), run, {
        observe: pending => observeStartExecutor(store, pending),
      }),
  };
}

/**
 * The install's trigger files with `on` that do not read, for its `unread_trigger_files`
 * item. A triggers directory that cannot be listed is itself the one entry: every run end
 * fails on it, and the rest of the queue still reads.
 */
export async function unreadTriggerFiles(): Promise<TriggerFileReport[]> {
  const directory = getTriggersPath();
  try {
    return (await readOnBindings(directory)).unread.map(({ file, reason, fix }) => ({
      file,
      reason,
      fix,
    }));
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
 * The queue every operator surface lists and reads through: the CLI's attention list and the
 * operator table's deps on the CLI and the server, which the chat agent's operation tools run
 * over too. It is {@link attentionQueueSource} with the install's `no_waker` item among the items
 * no run holds: the due continuations a wake pass would take, while the wakers' records
 * prove none can pass (`wakerAbsence`). So a ref one surface lists, every other reads. The
 * attention stream (`--watch`) reads `attentionQueueSource` and carries no `no_waker`.
 * The item names wakers as `hostWaking` does, the same list an answer on this host reports.
 */
export function operatorAttentionQueue<
  Store extends QueueStore & Pick<IWorkflowStore, 'listDueWorkflowContinuations'>,
>(store: Store, isolation: QueueIsolation, hostWaking: HostWaking): HostQueueSource<Store> {
  const source = attentionQueueSource(store, isolation);
  const { itemsWithoutRun } = source;
  return {
    ...source,
    itemsWithoutRun: async (scope, reads) => [
      ...((await itemsWithoutRun?.(scope, reads)) ?? []),
      ...(await installNoWakerItems(store, hostWaking)),
    ],
  };
}

/**
 * The install's `no_waker` item, when it has one: the due continuations a wake pass would
 * take, while the wakers' records prove none can pass (`wakerAbsence`).
 */
export function installNoWakerItems(
  store: Pick<IWorkflowStore, 'getCodebase' | 'listDueWorkflowContinuations'>,
  hostWaking: HostWaking
): Promise<NoWakerQueueItem[]> {
  return noWakerItems(store, {
    absence: async now => {
      const verdict = await wakerAbsence(now);
      return verdict.absent ? { lastPass: verdict.lastPass } : undefined;
    },
    // Every due run, not one pass's batch, so each reader can find their own among them.
    due: now => eligibleDueContinuations(store, now, Number.MAX_SAFE_INTEGER),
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
 * `no_waker` item and an answer's or signal's `not_scheduled` continuation all read it, so
 * on one host they cannot disagree. It reads the install config, so call it only once the
 * commands are needed.
 */
export async function installWakerCommands(hostWaking: HostWaking): Promise<string[]> {
  return wakerCommands(await installStoreKind(), {
    noWakeServer: hostWaking === 'no_wake_server',
  });
}

/** What the attention watch takes from a host's queue source: everything but the store. */
export function watchSource(
  source: AttentionQueueSource
): Pick<AttentionQueueSource, 'branchOf' | 'itemsWithoutRun'> {
  return {
    branchOf: source.branchOf,
    ...(source.itemsWithoutRun === undefined ? {} : { itemsWithoutRun: source.itemsWithoutRun }),
  };
}

/** A project that has a codebase row: what a project spec resolves to. */
export type RegisteredProjectRef = ProjectRef & { codebaseId: string };

/** The project a codebase row names, keyed the way `archon state` keys it. */
export function projectRefForCodebase(codebase: Codebase): RegisteredProjectRef {
  return {
    ...projectRef(projectKeyForCodebase(codebase, codebase.default_cwd), codebase),
    codebaseId: codebase.id,
  };
}

/** What a project spec names: a project, several codebases sharing the name, or nothing. */
export type ProjectSpecLookup =
  | { kind: 'found'; project: RegisteredProjectRef }
  | { kind: 'ambiguous'; candidates: readonly Codebase[] }
  | { kind: 'not_found' };

/**
 * What `--project <id|name|key>` names: a registered codebase by id, then by name, then by its
 * own project key (which differs from its name for a folder or `_local` project, and is what
 * Archon prints back as `--project`). A name or key two codebases share is ambiguous rather
 * than guessed. A key no codebase has is not found, even where it is an unregistered
 * directory's project: a mistyped key would otherwise read as a project with nothing in it.
 * Such a directory's runs are reached without a project, or from the directory itself
 * ({@link attentionProjectForCwd}).
 */
export async function projectRefOf(
  codebases: Pick<IWorkflowHostStore['codebases'], 'listCodebases'>,
  spec: string
): Promise<ProjectSpecLookup> {
  const registered = await codebases.listCodebases();
  const reference = resolveProjectReference(registered, spec);
  if (reference.kind === 'found')
    return { kind: 'found', project: projectRefForCodebase(reference.project) };
  if (reference.kind === 'ambiguous') return reference;
  const byKey = registered.filter(codebase => projectRefForCodebase(codebase).key === spec);
  if (byKey.length > 1) return { kind: 'ambiguous', candidates: byKey };
  const [keyed] = byKey;
  return keyed ? { kind: 'found', project: projectRefForCodebase(keyed) } : { kind: 'not_found' };
}

/**
 * The project a working directory belongs to, as `archon state` resolves it without
 * registering anything: its codebase, or the unregistered directory's project.
 */
export async function attentionProjectForCwd(
  codebases: Pick<
    IWorkflowHostStore['codebases'],
    'findCodebaseByDefaultCwd' | 'findCodebaseByPathPrefix' | 'listCodebaseClaims'
  >,
  cwd: string
): Promise<ProjectRef> {
  const { codebase, repoRoot } = await resolveCodebaseForPath(cwd, codebases);
  if (codebase) return projectRefForCodebase(codebase);
  return projectRef(projectKeyForCodebase(null, repoRoot ?? (await canonicalPath(cwd))), null);
}
