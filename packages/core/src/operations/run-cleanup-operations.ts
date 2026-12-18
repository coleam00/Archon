/**
 * The run cleanup operations: delete old runs with their files (`runDeleteOld`), remove the
 * files of runs whose rows are gone (`runRemoveOrphanFiles`), and remove the files of ended
 * runs past `retention.days` while keeping their rows (`runRetireFiles`). Each lists what it
 * would remove unless `yes` is given, and removes only then.
 *
 * What each removes stays decided by its owner: the store's old-run rule
 * (`deleteOldWorkflowRuns`, which `listOldWorkflowRuns` reads by), the state-revision prune,
 * `findOrphanRunFiles` and `removeOrphanRunFiles`, and `runConfiguredRetention`. These entries
 * only list or apply them and turn what stops them into a refusal. Retention the engine runs
 * on its own (`archon serve`, `workflow wake --watch`) calls `runConfiguredRetention` directly.
 */
import type { IWorkflowStore } from '@archon/workflows/store';
import { getArchonConfigPath } from '@archon/paths/archon-paths';
import { z } from 'zod';
import { loadOpenedStoreKind, otherStoreHistory } from '../config/store-selection';
import { runFilesReportSchema } from '../schemas/run-files';
import { getLog } from '../services/cleanup/log';
import { orphanRunFilesSchema, retentionReportSchema } from '../services/cleanup/reports';
import {
  ORPHAN_MIN_AGE_MS,
  findOrphanRunFiles,
  removeOrphanRunFiles,
  removeRunFiles,
} from '../services/cleanup/run-files';
import { runConfiguredRetention } from '../services/cleanup/run-retention';
import { inputInvalidRefusalSchema, operationOver, refusalSet } from './operation';
import { operatorDeclarations } from './operator-declarations';
import { notPermittedRefusalSchema } from './run-authorization';

export interface RunCleanupDeps {
  runCleanup: {
    store: Pick<
      IWorkflowStore,
      | 'deleteOldWorkflowRuns'
      | 'listOldWorkflowRuns'
      | 'pruneStateRevisions'
      | 'countPrunableStateRevisions'
      | 'getWorkflowRun'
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

/** What a removal that stopped part way already removed: the refusal's message says why. */
const removalIncomplete = <Result extends z.ZodType>(result: Result) =>
  z.object({ code: z.literal('removal_incomplete'), message: z.string(), result });

const FAILED =
  'Part of the removal was done and part could not be: the refusal carries what was already removed, and the paths that stay';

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

export const deleteOldResultSchema = z.discriminatedUnion('applied', [
  /** Without `yes`: the runs the delete would remove now, and the revisions it would prune. */
  z.object({
    days: z.number(),
    applied: z.literal(false),
    runs: z.array(oldRunSchema),
    stateRevisions: z.number(),
  }),
  /** With `yes`: the runs deleted, what removing their files did, and the revisions pruned. */
  z.object({
    days: z.number(),
    applied: z.literal(true),
    runs: z.array(oldRunSchema),
    files: runFilesReportSchema,
    stateRevisions: z.number(),
  }),
]);
export type DeleteOldResult = z.infer<typeof deleteOldResultSchema>;

export const deleteOldRefusalSchema = z.discriminatedUnion('code', [
  notPermittedRefusalSchema,
  inputInvalidRefusalSchema,
  /**
   * The runs were deleted, but a path of theirs stayed or the state revisions could not be
   * pruned (`stateRevisions` is then absent). The rows stay deleted.
   */
  removalIncomplete(
    z.object({
      days: z.number(),
      runs: z.array(oldRunSchema),
      files: runFilesReportSchema,
      stateRevisions: z.number().optional(),
    })
  ),
]);

export const deleteOldRefusals = refusalSet({
  name: 'RunDeleteOldRefusal',
  schema: deleteOldRefusalSchema,
  kinds: { not_permitted: 'forbidden', input_invalid: 'invalid', removal_incomplete: 'failed' },
  described: {
    forbidden: 'Only the operator or an admin can delete runs',
    invalid: 'The input does not fit the operation',
    failed: FAILED,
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
        `Delete ended runs started more than this many days ago, and state revisions older than that (default: ${String(DEFAULT_DELETE_OLD_DAYS)})`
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
      const { count } = await store.countPrunableStateRevisions(days);
      return {
        ok: true,
        result: { days, applied: false as const, runs: named(runs), stateRevisions: count },
      };
    }
    // The delete selects its runs under its own lock, so nothing is listed first: a listing
    // passed to it would open a gap between the two.
    const { runs } = await store.deleteOldWorkflowRuns(days);
    const files = await removeRunFiles(runs, store);
    const deleted = { days, runs: named(runs), files };
    const what = `Deleted ${String(runs.length)} run(s) older than ${String(days)} days`;
    let stateRevisions: number;
    try {
      ({ count: stateRevisions } = await store.pruneStateRevisions(days));
    } catch (error) {
      const err = error as Error;
      getLog().error({ err, days, deleted: runs.length }, 'run_cleanup.prune_failed');
      return deleteOldRefusals.refuse({
        code: 'removal_incomplete',
        message: `${what}, but failed to prune state revisions: ${err.message}. The runs stay deleted.`,
        result: deleted,
      });
    }
    if (files.failed.length > 0)
      return deleteOldRefusals.refuse({
        code: 'removal_incomplete',
        message: `${what}, but ${pathsLeft(files.failed)}. The runs stay deleted. ${orphansRetry(Date.now())}`,
        result: { ...deleted, stateRevisions },
      });
    return { ok: true, result: { ...deleted, applied: true as const, stateRevisions } };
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
  /**
   * This ARCHON_HOME also holds another store's history (`others` names it, with its path):
   * its runs have no row in the opened store, so their files are among the orphans. Nothing
   * was removed.
   */
  z.object({ code: z.literal('other_store_history'), message: z.string(), others: z.string() }),
  /** Removal left paths; the scan and what was removed are in `result`. */
  removalIncomplete(z.object({ ...orphanScan, removed: runFilesReportSchema })),
]);

export const removeOrphanFilesRefusals = refusalSet({
  name: 'RunRemoveOrphanFilesRefusal',
  schema: removeOrphanFilesRefusalSchema,
  kinds: {
    not_permitted: 'forbidden',
    input_invalid: 'invalid',
    other_store_history: 'conflict',
    removal_incomplete: 'failed',
  },
  described: {
    forbidden: 'Only the operator or an admin can remove the files of deleted runs',
    invalid: 'The input does not fit the operation',
    conflict:
      "This Archon home also holds another store's history, whose runs' files would read as orphans; nothing was removed",
    failed: FAILED,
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
  /** Run-file retention is off in this install's config (`retention.days: false`). */
  z.object({ code: z.literal('retention_off'), message: z.string() }),
  /** An applied pass left paths or events; the pass's report is in `result`. */
  removalIncomplete(retentionReportSchema),
]);

export const retireFilesRefusals = refusalSet({
  name: 'RunRetireFilesRefusal',
  schema: retireFilesRefusalSchema,
  kinds: {
    not_permitted: 'forbidden',
    input_invalid: 'invalid',
    retention_off: 'conflict',
    removal_incomplete: 'failed',
  },
  described: {
    forbidden: 'Only the operator or an admin can remove run files',
    invalid: 'The input does not fit the operation',
    conflict: 'Run-file retention is off in this install (retention.days: false)',
    failed: FAILED,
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
