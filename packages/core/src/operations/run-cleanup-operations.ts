/**
 * The run cleanup operations: delete old runs with their files and events (`runDeleteOld`),
 * remove the files of runs whose rows are gone (`runRemoveOrphanFiles`), and remove the files of
 * ended runs past `retention.days` while keeping their rows (`runRetireFiles`). Each lists what
 * it would remove unless `yes` is given, and removes only then.
 *
 * What each removes stays decided by its owner: the store's old-run rule
 * (`deleteOldWorkflowRuns`, which `listOldWorkflowRuns` reads by), its rule for the events of
 * deleted runs (`sweepDeletedRunEvents`, `countDeletedRunEvents`), the state-revision prune,
 * `findOrphanRunFiles` and `removeOrphanRunFiles`, and `runConfiguredRetention`. These entries
 * only list or apply them and turn what stops them into a refusal. Retention the engine runs
 * on its own (`archon serve`, `workflow wake --watch`) calls `runConfiguredRetention` directly.
 */
import type { IWorkflowStore } from '@archon/workflows/store';
import { getArchonConfigPath } from '@archon/paths/archon-paths';
import { z } from 'zod';
import { loadOpenedStoreKind, otherStoreHistory } from '../config/store-selection';
import { runFilesReportSchema } from '../schemas/run-files';
import { countedEvents, removeEventsInBatches } from '../services/cleanup/event-batches';
import { getLog } from '../services/cleanup/log';
import {
  eventRemovalSchema,
  orphanRunFilesSchema,
  retentionReportSchema,
} from '../services/cleanup/reports';
import {
  ORPHAN_MIN_AGE_MS,
  findOrphanRunFiles,
  removeOrphanRunFiles,
  removeRunFiles,
} from '../services/cleanup/run-files';
import { runConfiguredRetention } from '../services/cleanup/run-retention';
import {
  type DeclaredRefusal,
  inputInvalidRefusalSchema,
  operationOver,
  refusalSet,
} from './operation';
import type { NamedRunReads } from '../workflows/start-state';
import { operatorDeclarations } from './operator-declarations';
import { notPermittedRefusalSchema, notPermittedRefusals } from './run-authorization';

export interface RunCleanupDeps {
  runCleanup: {
    store: Pick<
      IWorkflowStore,
      | 'deleteOldWorkflowRuns'
      | 'listOldWorkflowRuns'
      | 'countDeletedRunEvents'
      | 'sweepDeletedRunEvents'
      | 'pruneStateRevisions'
      | 'countPrunableStateRevisions'
      | 'canBeShared'
      | keyof NamedRunReads
      | 'getCodebase'
      | 'listRunFilesRetention'
      | 'retireRunFiles'
      | 'countRunEventsPastRetention'
      | 'deleteRunEventsPastRetention'
    >;
  };
}

const operation = operationOver<RunCleanupDeps>();

/** The window `runDeleteOld` uses when its input names none. */
export const DEFAULT_DELETE_OLD_DAYS = 7;

const yesInput = z
  .boolean()
  .optional()
  .describe('Remove what is listed; without it, nothing is removed');

const removalIncomplete = <Result extends z.ZodType>(result: Result) =>
  z.object({ code: z.literal('removal_incomplete'), message: z.string(), result });

const removalIncompleteRefusals = {
  removal_incomplete: {
    kind: 'failed',
    meaning:
      'Part of the removal was done and part could not be. result says what was already removed and what stays; the message gives the cause.',
  },
} as const satisfies Record<'removal_incomplete', DeclaredRefusal>;

/**
 * The retry hint after a removal that left paths. The orphan cleanup waits until a path is
 * `ORPHAN_MIN_AGE_MS` past its last change, and a removal that failed part way has just
 * changed it, so the hint names that wait.
 */
function orphansRetry(now: number): string {
  const hours = String(ORPHAN_MIN_AGE_MS / 3_600_000);
  return (
    'Once the cause is fixed, runRemoveOrphanFiles with yes (on the CLI: `archon workflow cleanup --orphans --yes`) removes them. ' +
    `It waits until a path is ${hours} hours past its last change, so paths this removal touched may be listed only after ${new Date(now + ORPHAN_MIN_AGE_MS).toISOString()}. ` +
    'A path whose directory is outside the project workspace is never removed by Archon.'
  );
}

/** How many paths stayed, and the first with its error, for a refusal's message. */
function pathsLeft(failed: readonly { path: string; error: string }[]): string {
  return `${String(failed.length)} path(s) could not be removed (the first: ${failed[0]?.path ?? ''}: ${failed[0]?.error ?? ''})`;
}

// ---------------------------------------------------------------------------
// runDeleteOld
// ---------------------------------------------------------------------------

const oldRunSchema = z.object({ id: z.string(), codebaseId: z.string().nullable() });

/**
 * `events` is the event rows gone for good (or that would go): those of the deleted runs, and the
 * copies that earlier deletes left. The store copies each event a delete removes, so the rows the
 * sweep removed count both.
 */
export const deleteOldResultSchema = z.discriminatedUnion('applied', [
  /** Without `yes`: what the delete would remove now, and the revisions it would prune. */
  z.object({
    days: z.number(),
    applied: z.literal(false),
    runs: z.array(oldRunSchema),
    events: eventRemovalSchema,
    stateRevisions: z.number(),
  }),
  /** With `yes`: the runs deleted, what removing their files did, and the revisions pruned. */
  z.object({
    days: z.number(),
    applied: z.literal(true),
    runs: z.array(oldRunSchema),
    files: runFilesReportSchema,
    events: eventRemovalSchema,
    stateRevisions: z.number(),
  }),
]);
export type DeleteOldResult = z.infer<typeof deleteOldResultSchema>;

export const deleteOldRefusalSchema = z.discriminatedUnion('code', [
  notPermittedRefusalSchema,
  inputInvalidRefusalSchema,
  /** `stateRevisions` is absent when the state revisions could not be pruned. */
  removalIncomplete(
    z.object({
      days: z.number(),
      runs: z.array(oldRunSchema),
      files: runFilesReportSchema,
      events: eventRemovalSchema,
      stateRevisions: z.number().optional(),
    })
  ),
]);

export const deleteOldRefusals = refusalSet({
  name: 'RunDeleteOldRefusal',
  schema: deleteOldRefusalSchema,
  byCode: {
    ...notPermittedRefusals,
    ...removalIncompleteRefusals,
  },
});

const runDeleteOld = operation(operatorDeclarations.runDeleteOld, {
  input: z.strictObject({
    days: z
      .number()
      .int()
      .min(0)
      .optional()
      .describe(
        `Delete runs that ended more than this many days ago, with the events left of runs deleted before, and state revisions older than that (default: ${String(DEFAULT_DELETE_OLD_DAYS)})`
      ),
    yes: yesInput,
  }),
  result: deleteOldResultSchema,
  refusals: { set: deleteOldRefusals, codes: ['removal_incomplete'] },
  run: async ({ runCleanup: { store } }, { days = DEFAULT_DELETE_OLD_DAYS, yes }) => {
    const named = (runs: readonly { id: string; codebase_id: string | null }[]) =>
      runs.map(run => ({ id: run.id, codebaseId: run.codebase_id }));
    if (yes !== true) {
      const { runs } = await store.listOldWorkflowRuns(days);
      const events = countedEvents(await store.countDeletedRunEvents(days));
      const { count } = await store.countPrunableStateRevisions(days);
      return {
        ok: true,
        result: { days, applied: false as const, runs: named(runs), events, stateRevisions: count },
      };
    }
    // The delete selects its runs under its own lock, so nothing is listed first: a listing
    // passed to it would open a gap between the two. What a later step cannot do stops none of
    // the others, and every cause is in the refusal.
    const { runs, failure } = await store.deleteOldWorkflowRuns(days);
    const unfinished: string[] = [];
    if (failure) unfinished.push(`the other old runs could not be deleted (${failure.message})`);
    const files = await removeRunFiles(runs, store);
    const swept = await removeEventsInBatches(batch => store.sweepDeletedRunEvents(batch));
    if (swept.failure)
      unfinished.push(`events of deleted runs are left (${swept.failure.message})`);
    const deleted = { days, runs: named(runs), files, events: swept.events };
    let stateRevisions: number | undefined;
    try {
      ({ count: stateRevisions } = await store.pruneStateRevisions(days));
    } catch (error) {
      const err = error as Error;
      getLog().error({ err, days, deleted: runs.length }, 'run_cleanup.prune_failed');
      unfinished.push(`state revisions could not be pruned (${err.message})`);
    }
    if (stateRevisions !== undefined && unfinished.length === 0 && files.failed.length === 0)
      return { ok: true, result: { ...deleted, applied: true as const, stateRevisions } };
    const causes = files.failed.length > 0 ? [...unfinished, pathsLeft(files.failed)] : unfinished;
    const hints = [
      ...(unfinished.length > 0
        ? [
            `Once the cause is fixed, the same delete again (on the CLI: \`archon workflow cleanup --days ${String(days)} --yes\`) finishes it.`,
          ]
        : []),
      ...(files.failed.length > 0 ? [orphansRetry(Date.now())] : []),
    ];
    return deleteOldRefusals.refuse({
      code: 'removal_incomplete',
      message: `Deleted ${String(runs.length)} run(s) older than ${String(days)} days, but ${causes.join('; ')}. The runs stay deleted. ${hints.join(' ')}`,
      result: stateRevisions === undefined ? deleted : { ...deleted, stateRevisions },
    });
  },
});

// ---------------------------------------------------------------------------
// runRemoveOrphanFiles
// ---------------------------------------------------------------------------

const orphanScan = {
  /**
   * The store this operation opened. A PostgreSQL database it did not open leaves nothing in
   * the home to find, so on any other store the listed paths may include its runs' files.
   */
  openedStore: z.enum(['files', 'sqlite', 'postgresql']),
  scan: orphanRunFilesSchema,
};

export const removeOrphanFilesResultSchema = z.discriminatedUnion('applied', [
  /** Without `yes`, or with nothing to remove: what the scan found, and nothing removed. */
  z.object({ ...orphanScan, applied: z.literal(false) }),
  /** With `yes`: what the scan found and what removing its orphans did. */
  z.object({ ...orphanScan, applied: z.literal(true), removed: runFilesReportSchema }),
]);
export type RemoveOrphanFilesResult = z.infer<typeof removeOrphanFilesResultSchema>;

export const removeOrphanFilesRefusalSchema = z.discriminatedUnion('code', [
  notPermittedRefusalSchema,
  inputInvalidRefusalSchema,
  z.object({ code: z.literal('other_store_history'), message: z.string(), others: z.string() }),
  removalIncomplete(z.object({ ...orphanScan, removed: runFilesReportSchema })),
]);

export const removeOrphanFilesRefusals = refusalSet({
  name: 'RunRemoveOrphanFilesRefusal',
  schema: removeOrphanFilesRefusalSchema,
  byCode: {
    ...notPermittedRefusals,
    other_store_history: {
      kind: 'conflict',
      meaning:
        "This Archon home also holds another store's history, which others names, and its runs' files would read as orphans. Nothing was removed.",
    },
    ...removalIncompleteRefusals,
  },
});

const runRemoveOrphanFiles = operation(operatorDeclarations.runRemoveOrphanFiles, {
  input: z.strictObject({ yes: yesInput }),
  result: removeOrphanFilesResultSchema,
  refusals: {
    set: removeOrphanFilesRefusals,
    codes: ['other_store_history', 'removal_incomplete'],
  },
  run: async ({ runCleanup: { store } }, { yes }) => {
    const scan = await findOrphanRunFiles(store);
    const listed = { openedStore: await loadOpenedStoreKind(), scan };
    if (yes !== true || scan.orphans.length === 0)
      return { ok: true, result: { ...listed, applied: false as const } };
    const others = await otherStoreHistory(listed.openedStore);
    if (others !== undefined)
      return removeOrphanFilesRefusals.refuse({
        code: 'other_store_history',
        message:
          `Nothing was removed: this ARCHON_HOME also holds ${others}. Its runs have no row in the ` +
          'store this operation opened, so their files are among the orphans runRemoveOrphanFiles lists ' +
          'without yes (on the CLI: `archon workflow cleanup --orphans`). Removing ' +
          'those paths deletes the artifacts and logs of runs that history still holds, even ' +
          'after the history is moved out of ARCHON_HOME. Remove by hand only the paths you have checked.',
        others,
      });
    const removed = await removeOrphanRunFiles(scan.orphans);
    if (removed.failed.length > 0)
      return removeOrphanFilesRefusals.refuse({
        code: 'removal_incomplete',
        message: `Removed part of the listed files, but ${pathsLeft(removed.failed)}. ${orphansRetry(Date.now())}`,
        result: { ...listed, removed },
      });
    return { ok: true, result: { ...listed, applied: true as const, removed } };
  },
});

// ---------------------------------------------------------------------------
// runRetireFiles
// ---------------------------------------------------------------------------

export const retireFilesRefusalSchema = z.discriminatedUnion('code', [
  notPermittedRefusalSchema,
  inputInvalidRefusalSchema,
  z.object({ code: z.literal('retention_off'), message: z.string() }),
  removalIncomplete(retentionReportSchema),
]);

export const retireFilesRefusals = refusalSet({
  name: 'RunRetireFilesRefusal',
  schema: retireFilesRefusalSchema,
  byCode: {
    ...notPermittedRefusals,
    retention_off: {
      kind: 'conflict',
      meaning:
        'Run-file retention is off in the install config (retention.days is false), so no files were checked or removed.',
    },
    ...removalIncompleteRefusals,
  },
});

const runRetireFiles = operation(operatorDeclarations.runRetireFiles, {
  input: z.strictObject({ yes: yesInput }),
  result: retentionReportSchema,
  refusals: { set: retireFilesRefusals, codes: ['retention_off', 'removal_incomplete'] },
  run: async ({ runCleanup: { store } }, { yes }) => {
    const report = await runConfiguredRetention(async () => store, { apply: yes === true });
    if (report === undefined)
      return retireFilesRefusals.refuse({
        code: 'retention_off',
        message: `Run-file retention is off (retention.days: false in ${getArchonConfigPath()}).`,
      });
    if (report.applied && report.failed.length > 0)
      return retireFilesRefusals.refuse({
        code: 'removal_incomplete',
        message: `Removed part of the files of runs that ended more than ${String(report.days)} days ago, but ${pathsLeft(report.failed)}. Their rows stay.`,
        result: report,
      });
    return { ok: true, result: report };
  },
});

/** The run cleanup operations; each is an entry on the operator table. */
export const runCleanupOperationEntries = {
  runDeleteOld,
  runRemoveOrphanFiles,
  runRetireFiles,
} as const;
