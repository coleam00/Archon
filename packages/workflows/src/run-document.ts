/**
 * One run as a read of it answers (`runGet`, `archon workflow get --json`): the run as the run list
 * shows it (`run-summary.ts`) and what is told of one run only. It is built field by field, like
 * the summary: the row, its `metadata`, and user and conversation ids never enter it. A host makes
 * the read (`RunRead`); this module owns the shape and its names.
 */
import { z } from 'zod';
import { attentionQueueItemSchema, type RunAttentionQueueItem } from './attention-queue';
import type { CapacityWait } from './capacity-wait';
import { refusedResume, refusedResumeSchema } from './failed-run-way-on';
import { shownOperatorMessages, shownOperatorMessageSchema } from './operator-message';
import type { FailedRunWayOn } from './run-failed-text';
import type { ListedProject } from './run-fields';
import { runFailureReason } from './run-failure-reason';
import type { ListedRunRow } from './run-list';
import { runLoopRoundSchema, runLoopRounds, runNodeSchema, runNodes } from './run-nodes';
import { resultCommitOf, runResultReadSchema } from './run-result';
import { runResultOf } from './run-result-document';
import { runSummary, runSummarySchema } from './run-summary';
import { runWaits, runWaitsSchema } from './run-waits';
import { readInstalledPack } from './run-pack';
import { archonBuildEntrySchema, readArchonBuilds } from './schemas/archon-builds';
import { checkoutObservationSchema } from './schemas/checkout-observation';
import {
  installedFolderPackRecordSchema,
  installedPluginRecordSchema,
} from './schemas/installed-pack-record';
import { SUBRUN_METADATA_KEYS } from './schemas/run-metadata';
import { recordedSpendSchema, type RunUsageReport } from './schemas/run-usage-report';
import { readRerunRequests, runRerunSchema } from './schemas/run-rerun';
import {
  checkoutHandoffSchema,
  readAsksCheckout,
  tryReadCheckoutHandoff,
} from './schemas/start-checkout';
import { stopFactsSchema, type StopFacts } from './schemas/stop-facts';
import type { TerminalRecord } from './schemas/terminal-record';
import type { WorkflowEventRow } from './schemas/workflow-event';
import type { WorkflowRun } from './schemas/workflow-run';
import type { RunOwnerObservation } from './schemas/workflow-run-listing';
import { subRunSchema, type SubRun } from './sub-runs';
import { runThroughputSchema, type RunThroughput } from './throughput';
import { readWorkflowNotices, workflowNoticeDataSchema } from './workflow-notice';

/** The run and node that asked for a run's start; `nodePath` is null when it was not recorded. */
const requestingRunSchema = z.object({
  runId: z.string(),
  nodePath: z.string().nullable(),
});
export type RequestingRun = z.infer<typeof requestingRunSchema>;

const inputsSchema = z.record(z.string(), z.string());

const installedPackSchema = z.union([
  installedPluginRecordSchema.omit({ key: true }).extend({ tag: z.string().nullable() }),
  installedFolderPackRecordSchema.omit({ key: true }),
]);

/** The fields a read can leave unread without failing. */
const unreadFieldSchema = z.enum([
  'refusedResume',
  'attentionItems',
  'stopFacts',
  'requestedBy',
  'links.continuedBy',
  'links.subRuns',
  'checkout.branch',
  'waits.capacity',
]);

export const runDocumentSchema = runSummarySchema
  .extend({
    kind: z.literal('run'),
    /** The run's whole message. */
    message: z.string(),
    /** Its declared inputs by name, as text. */
    inputs: inputsSchema,
    requestedBy: requestingRunSchema.nullable(),
    /** Why it failed, or completed with a failed outcome, in short; empty for any other run. */
    reason: z.array(z.string()),
    /** The whole recorded error. */
    error: z.string().nullable(),
    firstFailedNode: z.string().nullable(),
    refusedResume: refusedResumeSchema
      .nullable()
      .describe(
        "What a failed run that cannot be resumed says of itself: `lines` give the reason and the way on, in the words attention uses, for an operator to read. `restartable` is true when the way on is a restart from the run's record (`runRestart`). Null for a run that did not fail or can be resumed"
      ),
    stopFacts: stopFactsSchema
      .nullable()
      .describe(
        'What is beside a failed run, as attention shows it on the stop: what else stopped in its project around then, and the run that caused it. Null for a run whose status is not failed'
      ),
    /** What the run returned, or why it has no result. */
    result: runResultReadSchema,
    /** The commit the result holds at; null when it holds at none. */
    resultCommit: z.string().nullable(),
    /** Each node and its state; `verbose` adds output, timing, execution and provider sessions. */
    nodes: z.array(runNodeSchema),
    /** Each round of each loop, its nodes as in `nodes`; empty for a run that did not loop. */
    loopRounds: z.array(runLoopRoundSchema),
    spend: recordedSpendSchema.describe(
      'What the run spent, with what each figure covers. Until the run ends it adds up what its nodes recorded so far, where runList gives the total stored on the run'
    ),
    attentionItems: z
      .array(attentionQueueItemSchema)
      .nullable()
      .describe(
        'What the run itself needs, as attention lists it. Empty for a run that has ended: what its failure still needs is an entry of its own in attentionFeed'
      ),
    waits: runWaitsSchema,
    links: z.object({
      /** The run this one took over. */
      continues: z.string().nullable(),
      /** Every run that took this one over, in any project, newest first. */
      continuedBy: z.array(z.string()).nullable(),
      subRuns: z
        .array(subRunSchema)
        .nullable()
        .describe(
          'Every run this one started directly, finished or not, oldest first. What a sub-run started itself is in its own document'
        ),
    }),
    checkout: z.object({
      path: z.string().nullable(),
      /** Whether `path` is there now; false for a run with no path. */
      exists: z.boolean(),
      branch: z.string().nullable(),
      /** The checkout as the run found it when it began. */
      baseline: checkoutObservationSchema.nullable(),
      /** The run whose checkout this one was given. */
      from: z.string().nullable(),
      /** Whether it works on a copy, so that the run in `from` still holds the checkout. */
      copy: z.boolean(),
      /** What its end left for the next start: the run that holds the checkout, or why there is none. */
      left: z.union([checkoutHandoffSchema, z.object({ refused: z.string() })]).nullable(),
    }),
    /** What its nodes and the engine told whoever watches, oldest first. */
    notices: z.array(workflowNoticeDataSchema.extend({ at: z.string() })),
    reruns: z
      .array(runRerunSchema)
      .describe(
        'Each request to do finished steps again with everything that depends on them, oldest first: the steps the operator named, why, and who asked'
      ),
    /** The messages operators sent its steps (`runSteer`), and what became of each, oldest first. */
    operatorMessages: z.array(shownOperatorMessageSchema),
    /** The keys of the workflow file that Archon does not know and ignored. */
    ignoredKeys: z.array(z.string()),
    archonBuilds: z
      .array(archonBuildEntrySchema.extend({ commit: z.string().nullable() }))
      .describe(
        'Every Archon that ran the run, in order, each with its version and commit. A run that failed before it began has the Archon that failed it, with `on: start`. Empty when none is recorded: the run is still pending, was cancelled before it began, or is older than this record. A first entry with `on: resume` means that the Archon that started the run is not recorded'
      ),
    installedPack: installedPackSchema
      .nullable()
      .describe(
        'The installed pack its workflow came from: the `commit` and `tag` of one from GitHub, or the `digest` of one installed from a folder. Null when it came from elsewhere or the pack is not recorded'
      ),
    throughput: runThroughputSchema.optional().describe('Only when throughput was asked for'),
    unread: z
      .array(unreadFieldSchema)
      .describe('The fields that could not be read: each is null here, whatever it would say'),
  })
  .meta({ id: 'RunDocument' });
export type RunDocument = z.infer<typeof runDocumentSchema>;

/** What a host read of one run. A fact that is undefined could not be read. */
export interface RunRead {
  run: ListedRunRow;
  /** The run's events in order, those of its providers left out. */
  events: readonly WorkflowEventRow[];
  terminalRecord: TerminalRecord | null;
  usage: RunUsageReport;
  project: ListedProject | null;
  owner: RunOwnerObservation | null;
  /** How its work goes on; null for a run that has not failed. */
  wayOn: FailedRunWayOn | null | undefined;
  /** What is beside it; null for a run that has not failed. */
  stopFacts: StopFacts | null | undefined;
  requestedBy: RequestingRun | null | undefined;
  attentionItems: readonly RunAttentionQueueItem[] | undefined;
  capacityWait: CapacityWait | null | undefined;
  continuedBy: readonly WorkflowRun[] | undefined;
  subRuns: readonly SubRun[] | undefined;
  checkout: { path: string | null; exists: boolean; branch: string | null | undefined };
  throughput?: RunThroughput;
}

/** `verbose` adds the details of each node. */
export function runDocument(read: RunRead, detail: { verbose: boolean }): RunDocument {
  const { run, events, terminalRecord, usage, checkout } = read;
  const facts: Record<z.infer<typeof unreadFieldSchema>, unknown> = {
    refusedResume: read.wayOn,
    attentionItems: read.attentionItems,
    stopFacts: read.stopFacts,
    requestedBy: read.requestedBy,
    'links.continuedBy': read.continuedBy,
    'links.subRuns': read.subRuns,
    'checkout.branch': checkout.branch,
    'waits.capacity': read.capacityWait,
  };
  const { error } = run.metadata;
  return {
    ...runSummary(run, read),
    kind: 'run',
    message: run.user_message,
    inputs: inputsSchema.safeParse(run.metadata[SUBRUN_METADATA_KEYS.inputs]).data ?? {},
    requestedBy: read.requestedBy ?? null,
    reason: runFailureReason(run, events),
    error: typeof error === 'string' ? error : (terminalRecord?.error ?? null),
    firstFailedNode: terminalRecord?.first_failed_node ?? null,
    refusedResume: refusedResume(run.id, read.wayOn ?? null),
    stopFacts: read.stopFacts ?? null,
    result: runResultOf(run, events).result,
    resultCommit: resultCommitOf(terminalRecord),
    nodes: runNodes(run, events, detail),
    loopRounds: runLoopRounds(run, events, detail),
    spend: { ...usage.totals, coverage: usage.coverage },
    attentionItems: read.attentionItems === undefined ? null : [...read.attentionItems],
    waits: runWaits(run, read.capacityWait ?? null),
    links: {
      continues: run.adopted_from_run_id,
      continuedBy: read.continuedBy?.map(({ id }) => id) ?? null,
      subRuns: read.subRuns === undefined ? null : [...read.subRuns],
    },
    checkout: {
      path: checkout.path,
      exists: checkout.exists,
      branch: checkout.branch ?? null,
      baseline: run.checkout_baseline,
      ...checkoutHandoffs(run),
    },
    notices: readWorkflowNotices(events),
    reruns: readRerunRequests(events),
    operatorMessages: shownOperatorMessages(run, events),
    ignoredKeys: readIgnoredKeys(events),
    archonBuilds: readArchonBuilds(run.metadata).map(build => ({
      ...build,
      commit: build.commit ?? null,
    })),
    installedPack: installedPackOf(run),
    ...(read.throughput === undefined ? {} : { throughput: read.throughput }),
    unread: unreadFieldSchema.options.filter(field => facts[field] === undefined),
  };
}

function installedPackOf(run: WorkflowRun): RunDocument['installedPack'] {
  const pack = readInstalledPack(run);
  if (pack === undefined) return null;
  const { key: _key, ...shown } = pack;
  return 'digest' in shown ? shown : { ...shown, tag: shown.tag ?? null };
}

/** The checkout `run` was given by another, and the one its end left. */
function checkoutHandoffs(
  run: WorkflowRun
): Pick<RunDocument['checkout'], 'from' | 'copy' | 'left'> {
  const given = tryReadCheckoutHandoff(run);
  const left = readAsksCheckout(run);
  return {
    from: given?.runId ?? null,
    copy: given?.lane === 'copy',
    left: left === undefined ? null : 'refused' in left ? left : left.handoff,
  };
}

/**
 * The keys the engine ignored in the workflow file, which it records once when the run starts,
 * whatever started it: where no conversation got them (CLI, HTTP), this is how they are read.
 */
export function readIgnoredKeys(events: readonly WorkflowEventRow[]): string[] {
  return events.flatMap(({ event_type, data }) =>
    event_type === 'workflow_parse_warnings' && Array.isArray(data?.warnings)
      ? data.warnings.filter((warning): warning is string => typeof warning === 'string')
      : []
  );
}
