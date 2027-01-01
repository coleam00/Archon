import { z } from 'zod';
import type { RecordedStart } from '../recorded-starts';
import {
  operatorStartCommand,
  replacedStartText,
  startSubject,
  withdrawCommand,
} from '../start-commands';
import type { KeptSourceMessage } from '../webhook-source-plugin';
import type { IAttentionRuleStore } from './attention-rule';
import type { SourceReceiptAcceptance } from './resource-start';
import { startIdSchema } from './start-id';

/**
 * Where a start of one binding stands: `pending` while no drain of its host has prepared it.
 * `runId` is the run it admitted or queued, else null: the start's id, which it has all along.
 */
export const startStandingSchema = z.object({
  startId: startIdSchema,
  status: z.enum(['admitted', 'queued', 'pending']),
  runId: z.string().nullable(),
});
export type StartStanding = z.infer<typeof startStandingSchema>;

/**
 * A restart of a run that has not come to an end: its start still waits (`pending`, `queued`),
 * or the run it admitted is live. `receiptId` is the restart's. See
 * `IStartAcceptanceStore.openRestarts`.
 */
export const openRestartSchema = startStandingSchema.extend({
  receiptId: z.string(),
});
export type OpenRestart = z.infer<typeof openRestartSchema>;

/**
 * A start that supersedes a run and still waits, so it has no run: an admitted one is that run.
 * `receiptId` is its own.
 */
export const supersedingStartSchema = openRestartSchema.extend({
  status: openRestartSchema.shape.status.exclude(['admitted']),
});
export type SupersedingStart = z.infer<typeof supersedingStartSchema>;

/**
 * What does the work of a failed run again, or waits to (`IStartAcceptanceStore.readRunRepair`): a
 * live `run`, a `start` that supersedes a run of the same failure and still waits, or the open
 * `restart` of run `of`, which is the failed run or another of the same failure.
 */
export type RunRepair =
  | { by: 'run'; runId: string }
  | { by: 'start'; start: SupersedingStart }
  | { by: 'restart'; of: string; restart: OpenRestart };

/**
 * An open restart as a surface reports it: `withdrawCommand` drops it while its start still
 * waits, and is absent once its run is admitted, which no withdraw takes.
 */
export const reportedOpenRestartSchema = openRestartSchema.extend({
  withdrawCommand: z.string().optional(),
});
export type ReportedOpenRestart = z.infer<typeof reportedOpenRestartSchema>;

/** The one place that decides whether an open restart can be withdrawn. */
export function reportOpenRestart(restart: OpenRestart): ReportedOpenRestart {
  return restart.status === 'admitted'
    ? restart
    : { ...restart, withdrawCommand: withdrawCommand(restart) };
}

/** A `RunRepair` as a surface reports it. */
export const reportedRunRepairSchema = z.discriminatedUnion('by', [
  z.object({ by: z.literal('run'), runId: z.string() }),
  z.object({
    by: z.literal('start'),
    start: supersedingStartSchema.extend({ withdrawCommand: z.string() }),
  }),
  z.object({ by: z.literal('restart'), of: z.string(), restart: reportedOpenRestartSchema }),
]);
export type ReportedRunRepair = z.infer<typeof reportedRunRepairSchema>;

export function reportRunRepair(repair: RunRepair): ReportedRunRepair {
  switch (repair.by) {
    case 'run':
      return repair;
    case 'start':
      return {
        ...repair,
        start: { ...repair.start, withdrawCommand: withdrawCommand(repair.start) },
      };
    case 'restart':
      return { ...repair, restart: reportOpenRestart(repair.restart) };
  }
}

/** Another start on the item was recorded since the caller read it, so its receipt was not. */
export class ItemStartsMovedError extends Error {
  constructor(readonly itemKey: string) {
    super(`Another start on item '${itemKey}' was recorded while this one was being decided.`);
    this.name = 'ItemStartsMovedError';
  }
}

/** What starts the work of a refused start that is not retried any more. */
function startAnewText({ bindingId }: RecordedStart): string {
  const command = operatorStartCommand(bindingId);
  return `If the work is wanted after all, ${command === undefined ? 'let its binding start again, from a fire or its own event, or start its workflow by hand (on the CLI: archon workflow run)' : `start it anew (on the CLI: ${command})`}.`;
}

/** The refused start a retry names was withdrawn, so nobody wants it: nothing was recorded. */
export class RefusedStartWithdrawnError extends Error {
  constructor(refused: RecordedStart) {
    super(
      `${startSubject(refused)} was refused and then withdrawn, so it is not retried. ${startAnewText(refused)}`
    );
    this.name = 'RefusedStartWithdrawnError';
  }
}

/** The refused start a retry names was replaced by later work, run or start `by`: nothing was recorded. */
export class RefusedStartReplacedError extends Error {
  constructor(refused: RecordedStart, by: string) {
    super(
      `${startSubject(refused)} ${replacedStartText(by)}, so it is not retried. ${startAnewText(refused)}`
    );
    this.name = 'RefusedStartReplacedError';
  }
}

/** Recording a start as a receipt (`IResourceStartStore`). */
export interface IStartAcceptanceStore extends IAttentionRuleStore {
  /**
   * Record a receipt and the starts its bindings make. A binding with `wake` is resolved
   * here, in the same transaction, against the open waits (see `wake` on the binding
   * intent): it starts on the wait's item or is recorded as not started, so an event that
   * arrives twice wakes a set once. A replayed delivery resolves nothing.
   *
   * A restart of a run (`startCause`) whose earlier restart is still open (`openRestarts`) is
   * a replay too: nothing is written and `receiptId` is the open restart's. Restarts of one
   * run take turns, so of several sent at once one is written.
   *
   * A retry (`retries`) of a refused start that was withdrawn throws
   * `RefusedStartWithdrawnError` and writes nothing. It takes turns with that withdrawal
   * (`withdrawStartBinding`), so of the two only one takes effect. A retry of one that later work
   * replaced throws `RefusedStartReplacedError`.
   *
   * `keep` is the verified message the acceptance is of. It is kept, with the receipt, when a
   * binding was refused before its start was recorded (`refusalRedelivers`), until each such
   * refusal is started or withdrawn (`keptMessage`). A store without items keeps none.
   */
  acceptStartReceipt(
    input: SourceReceiptAcceptance,
    keep?: KeptSourceMessage
  ): Promise<{ receiptId: string; replay: boolean }>;
  /**
   * Record whether the caller of start `receiptId` is owed its outcome: it is when it was
   * answered before the start settled, until it is shown the refusal. `listRefusedStarts` reads it.
   */
  recordAnswerOwed(receiptId: string, owed: boolean): Promise<void>;
  /**
   * The open restart of each run in `runIds` that has one, by the restarted run's id: its
   * binding is still owed a preparation (`OWED_START_BINDING_STATUSES`), whether or not its
   * intent reads, or its request is queued, or its request was admitted and the run is live.
   * One withdrawn, refused, or whose run ended is not open. The oldest, when an install
   * recorded several. No ids read nothing.
   */
  openRestarts(runIds: readonly string[]): Promise<ReadonlyMap<string, OpenRestart>>;
  /**
   * What holds the failure of run `runId` back from attention (`listStoppedItemRuns`,
   * `listRunFailures`): a restart of it, a run that supersedes it, or one of theirs, that waits or
   * runs. Null when nothing does, and in a store whose lists hold no failure back.
   */
  readRunRepair(runId: string): Promise<RunRepair | null>;
  /**
   * The run that carries the ended failure of run `runId` on: another run of the same failure that
   * failed in its turn and whose own failure has not ended. Null when there is none, when a run of
   * the same failure that was created after run `runId` completed, and in a store that ends no
   * failure.
   */
  readFailureCarrier(runId: string): Promise<string | null>;
  /**
   * How many receipts name item key `itemKey`, on the receipt or on one of its bindings. Every
   * start on an item is a receipt and none is deleted, so the number moves whenever one
   * arrives. The key goes without its project, so a start on the same key elsewhere costs a
   * second look and never hides one.
   */
  countItemStartReceipts(itemKey: string): Promise<number>;
  /**
   * `acceptStartReceipt` for a start decided on how its item stands: read the count first, then
   * the item, then write with that count (`startsSeen`). It is refused with
   * `ItemStartsMovedError`, writing nothing, unless the receipt's item key still has as many,
   * and two such writes on one key never both pass on the same number. A store without items
   * refuses this and the count.
   */
  acceptStartReceiptIfUnmoved(
    input: SourceReceiptAcceptance,
    startsSeen: number
  ): Promise<{ receiptId: string; replay: boolean }>;
}

/** `openRestarts` as a surface reports each one. */
export async function readOpenRestarts(
  store: Pick<IStartAcceptanceStore, 'openRestarts'>,
  runIds: readonly string[]
): Promise<ReadonlyMap<string, ReportedOpenRestart>> {
  const open = await store.openRestarts(runIds);
  return new Map([...open].map(([runId, restart]) => [runId, reportOpenRestart(restart)]));
}
