import { z } from 'zod';
import type {
  ChecksObservation,
  CommitChecksObservation,
  ForgeSubjectRef,
  PrReviewsObservation,
  WorkItemLabelAdded,
  WorkItemList,
  WorkItemOpened,
} from '@archon/forge';
import { type ItemWaitAbout, type ItemWaitSubject, itemWaitAboutSchema } from './schemas/item-wait';
import { sourceReceiptAcceptanceSchema } from './schemas/resource-start';

export interface WebhookSourceRequest {
  body: string;
  headers: Record<string, string>;
  receivedAt: string;
}

/**
 * A source plugin's bindings carry no `startOverrides`. A run config layer names `env:`
 * values and provider settings for a start, and `--model` rebinds its tiers, so choosing
 * either is the operator's decision about that start rather than something a webhook
 * payload's handler may take. `trigger fire --config|--model` is the only producer, and a
 * plugin that sends the field is refused rather than having it dropped.
 *
 * Every acceptance a plugin returns is this one schema — a webhook's, an observation's, and
 * each label read's inside it — so a refusal names the field that carried it and no second
 * walk has to repeat the rule.
 */
export const sourcePluginAcceptanceSchema = sourceReceiptAcceptanceSchema.refine(
  acceptance => acceptance.bindings.every(binding => binding.startOverrides === undefined),
  {
    message:
      "a source plugin's binding cannot choose a run config or models; only `trigger fire --config` and `--model` set them",
    path: ['bindings'],
  }
);

const changedRepoSchema = z.object({ host: z.string().min(1), path: z.string().min(1) }).strict();

/**
 * What a verified delivery says may have changed, by the observe reads that would show it:
 * those of the open waits about a commit or a branch, or on a pull request; and the declared
 * reads of a label, or of newly opened issues, in the repository. It decides nothing: the
 * read does.
 */
export const sourceChangeSchema = z.discriminatedUnion('kind', [
  z
    .object({ kind: z.literal('commit'), repo: changedRepoSchema, revision: z.string().min(1) })
    .strict(),
  z
    .object({ kind: z.literal('branch'), repo: changedRepoSchema, branch: z.string().min(1) })
    .strict(),
  z
    .object({
      kind: z.literal('pr'),
      repo: changedRepoSchema,
      number: z.number().int().positive(),
    })
    .strict(),
  z
    .object({ kind: z.literal('label'), repo: changedRepoSchema, label: z.string().min(1) })
    .strict(),
  z.object({ kind: z.literal('opened-issues'), repo: changedRepoSchema }).strict(),
]);
export type SourceChange = z.infer<typeof sourceChangeSchema>;

export const webhookSourceResultSchema = z.discriminatedUnion('status', [
  z.object({ status: z.literal('rejected'), reason: z.literal('unauthenticated') }).strict(),
  z
    .object({
      status: z.literal('received'),
      acceptance: sourcePluginAcceptanceSchema,
      /** Each rings the source's bell, so its observer makes the reads it names now. */
      changes: z.array(sourceChangeSchema).optional(),
    })
    .strict(),
]);
export type WebhookSourceResult = z.infer<typeof webhookSourceResultSchema>;

/** An open item wait, as the engine hands it to a source that observes waits. */
export interface ObservedItemWait {
  workflowName: string;
  event: string;
  about: ItemWaitAbout;
  /** The issue or pull request the wait names, or null when it names none. */
  subject: ItemWaitSubject | null;
  /** The key of the item the wait is on. */
  itemKey: string;
  /** The run that left the wait. */
  runId: string;
  /**
   * The repository URL of the project of the run that left the wait, when it has one. For a
   * binding that pins a repository, `pinnedRead` says where the wait is read instead.
   */
  remote: string | null;
  /**
   * The wait's deadline has passed; the poll still reads it because its wake is in the source's
   * `pastDeadlineWakes`. Not set when a delivery named the wait: its event is not late to read. A plugin reads it only for a binding whose event no webhook carries,
   * such as settled checks; the others keep their cutoff at the deadline.
   */
  pastDeadline?: true;
}

/**
 * Where a wait is read for a binding that pins a repository:
 * - `read`: at `remote`. The wait's project owns the repository: its registered URL, or a
 *   remote of its checkout, points there, as a fork clone's `upstream` does.
 * - `other-project`: nowhere. The binding is for another project and cannot wake this wait.
 * - `unserved`: nowhere, because no remote of the binding's own launch checkout points at the
 *   repository it pins, or that checkout's remotes cannot be read.
 * - `failed`: unknown, because the remotes of the wait's project checkout cannot be read.
 */
export type PinnedRead =
  | { kind: 'read'; remote: string }
  | { kind: 'other-project' }
  | { kind: 'unserved' | 'failed'; reason: string };

/**
 * Asks the engine for a `PinnedRead`; `cwd` is the binding's `launch.cwd`, and
 * `remoteAliases` the addresses the forge's plugin declares for its hosts, as a wake carries
 * them. The engine admits a forge read outside the wait's `remote` only where this answered
 * `read` in the same pass.
 */
export type PinnedReadOf = (input: {
  wait: ObservedItemWait;
  repo: { host: string; path: string };
  remoteAliases?: Readonly<Record<string, string>>;
  cwd: string;
}) => Promise<PinnedRead>;

export const observedLabelReadSchema = z
  .object({
    bindingId: z.string().min(1),
    repo: z.object({ host: z.string().min(1), path: z.string().min(1) }).strict(),
    label: z.string().min(1),
    /**
     * The logins the binding's selector admits as the label's adder, when it admits only
     * some (none, when empty), for reports. The plugin's match decides; the engine never
     * filters by it.
     */
    labellers: z.array(z.string().min(1)).optional(),
  })
  .strict();
/** One label a binding of a source starts on: the open issues and pull requests carrying it are listed. */
export type ObservedLabelRead = z.infer<typeof observedLabelReadSchema>;

/**
 * The label reads a source's bindings name, fixed when the plugin loads, so a plugin cannot
 * widen what it reads from one pass to the next. A label binding the source cannot observe
 * is `unserved`, with why.
 */
export const observedLabelsSchema = z
  .object({
    reads: z.array(observedLabelReadSchema),
    unserved: z
      .array(z.object({ bindingId: z.string().min(1), reason: z.string().min(1) }).strict())
      .default([]),
  })
  .strict();
export type ObservedLabels = z.input<typeof observedLabelsSchema>;

/**
 * The wakes (a workflow and its wait) whose waits a source keeps reading after their
 * deadline, for as long as they stay open: no webhook delivers their event, so a late event
 * can only be read. Every other wait stops being read at its deadline.
 */
export const pastDeadlineWakesSchema = z.array(
  z.object({ workflow: z.string().min(1), wait: z.string().min(1) }).strict()
);

const unservedBindingSchema = z
  .object({ bindingId: z.string().min(1), reason: z.string().min(1) })
  .strict();
/** A binding a source cannot observe, with why. */
export type UnservedBinding = z.infer<typeof unservedBindingSchema>;

const observedOpenedIssueReadSchema = z
  .object({
    bindingId: z.string().min(1),
    repo: z.object({ host: z.string().min(1), path: z.string().min(1) }).strict(),
  })
  .strict();
/** One binding a source starts on newly opened issues of one repository. */
export type ObservedOpenedIssueRead = z.infer<typeof observedOpenedIssueReadSchema>;

/**
 * The opened-issue reads a source's bindings name, fixed when the plugin loads as label
 * reads are. An opened-issue binding the source cannot observe is `unserved`, with why.
 */
export const observedOpenedIssuesSchema = z
  .object({
    reads: z.array(observedOpenedIssueReadSchema),
    unserved: z.array(unservedBindingSchema).default([]),
  })
  .strict();
export type ObservedOpenedIssues = z.input<typeof observedOpenedIssuesSchema>;

/** Bindings of a kind no observe read serves, such as a comment binding, with why. */
export const unservedBindingsSchema = z.array(unservedBindingSchema);

/** See `WebhookSourcePlugin.bells`. */
export const sourceBellsSchema = z
  .object({ remoteAliases: z.record(z.string(), z.string()) })
  .strict();

/**
 * The forge reads a source may make while it observes. Each refuses what nothing passed to
 * the same call names: a commit a wait is about; the head of a branch a wait is about; a
 * pull request (its reviews, or its checks
 * with the checks its base requires) a wait names as its subject, or whose number ends the
 * key of an item a wait is on; the open items of a repository with a label a declared read
 * names; and when a label was added to an issue or pull request that list returned in the
 * same call, as the kind it was listed as. A wait names a commit, branch or pull request at
 * its `remote`, and where `pinnedRead` answered `read` for it.
 */
export interface SourceForgeReader {
  commitChecks(input: { remote: string; revision: string }): Promise<CommitChecksObservation>;
  /**
   * The checks on the head of `branch`, the ones its pushes ran, with the checks the branch
   * requires. `revision` on the answer is the head that was read.
   */
  branchChecks(input: { remote: string; branch: string }): Promise<CommitChecksObservation>;
  prReviews(input: { remote: string; number: number }): Promise<PrReviewsObservation>;
  /** A commit's checks, with the checks the base of the pull request `number` requires. */
  prChecks(input: { remote: string; number: number; revision: string }): Promise<ChecksObservation>;
  /** The open items with the label: issues and pull requests both. */
  issuesWithLabel(input: { repo: ObservedLabelRead['repo']; label: string }): Promise<WorkItemList>;
  labelAdded(input: {
    repo: ObservedLabelRead['repo'];
    kind: ForgeSubjectRef['kind'];
    number: number;
    label: string;
  }): Promise<WorkItemLabelAdded>;
  /**
   * The open issues of a declared opened-issue read's repository created at or after
   * `since`, which must be the `since` the engine passed for that read in the same call.
   */
  issuesOpened(input: {
    repo: ObservedOpenedIssueRead['repo'];
    since: string;
  }): Promise<WorkItemOpened>;
}

const observedWaitSchema = z
  .object({
    workflowName: z.string(),
    event: z.string(),
    about: itemWaitAboutSchema,
    itemKey: z.string(),
  })
  .strict();

export const sourceObservationSchema = z
  .object({
    acceptances: z.array(sourcePluginAcceptanceSchema),
    /** Waits this source binds but cannot observe, with why. */
    unserved: z.array(z.object({ wait: observedWaitSchema, reason: z.string().min(1) }).strict()),
    /** Reads that failed; the other waits are still observed. */
    failed: z.array(z.object({ wait: observedWaitSchema, reason: z.string().min(1) }).strict()),
    /**
     * The acceptances a label read made, each with the read it belongs to, so the engine
     * knows when every issue one read listed is recorded.
     */
    labelAcceptances: z
      .array(
        z
          .object({
            bindingId: z.string().min(1),
            label: z.string().min(1),
            acceptance: sourcePluginAcceptanceSchema,
          })
          .strict()
      )
      .default([]),
    /** Label reads that failed, for one issue when `number` is set; the others still count. */
    labelFailures: z
      .array(
        z
          .object({
            bindingId: z.string().min(1),
            label: z.string().min(1),
            number: z.number().int().positive().optional(),
            reason: z.string().min(1),
          })
          .strict()
      )
      .default([]),
    /**
     * Opened-issue reads that failed. A plugin sends it only when the engine passed
     * `openedIssues`: an engine that predates it refuses an observation that carries it.
     * The issues the reads found go in `acceptances`.
     */
    openedIssueFailures: z.array(unservedBindingSchema).default([]),
  })
  .strict();
export type SourceObservation = z.infer<typeof sourceObservationSchema>;

/**
 * What a plugin's `observe` returns: `openedIssueFailures` only when the engine passed
 * `openedIssues`, so an engine that predates them still parses the result.
 */
export type SourceObservationInput = Omit<SourceObservation, 'openedIssueFailures'> &
  Partial<Pick<SourceObservation, 'openedIssueFailures'>>;

export interface WebhookSourcePlugin {
  receive(request: WebhookSourceRequest): Promise<WebhookSourceResult>;
  /** The label reads this source's bindings name, for `observe`; none when absent. */
  readonly observedLabels?: ObservedLabels;
  /** The opened-issue reads this source's bindings name, for `observe`; none when absent. */
  readonly observedOpenedIssues?: ObservedOpenedIssues;
  /** See `pastDeadlineWakesSchema`; none when absent. */
  readonly pastDeadlineWakes?: z.input<typeof pastDeadlineWakesSchema>;
  /**
   * The bindings of this source that no observe read serves, with why: on a source that
   * receives no webhooks they never start, and on one that does they start from the delivery.
   */
  readonly unservedBindings?: readonly UnservedBinding[];
  /**
   * Present when this source takes deliveries and leaves some of its bindings to its observe
   * reads: its deliveries then name `changes`, and the engine refuses to load it without
   * `observe`. `remoteAliases` are the addresses the forge declares for its hosts, by which a
   * wait's project is matched with a change's repository.
   */
  readonly bells?: Readonly<z.infer<typeof sourceBellsSchema>>;
  /**
   * The events the reads it is handed show: for the state the open waits name, and for the
   * open issues carrying a label in `labels`. The engine hands on every open wait and declared
   * read when the source's interval has passed, and only those a delivery's `changes` name, or
   * a wait that just opened, in between. A wait that names no binding of this source gets no
   * entry; one this source binds but cannot read is `unserved`, with why. `labels` holds only
   * reads this source declared. A read's `seenSince` is when the engine first saw it, or
   * `null` on that first sight: a label added before it is recorded as seen and starts
   * nothing, and on the first sight every label listed is.
   *
   * `openedIssues` holds the declared opened-issue reads past their first sight, each with
   * the `since` to list from; every issue listed is new and starts its binding. It is absent
   * when the engine predates opened-issue reads, and then the plugin reads no opened issues
   * and sends no `openedIssueFailures`.
   */
  observe?(input: {
    waits: readonly ObservedItemWait[];
    labels: readonly (ObservedLabelRead & { seenSince: string | null })[];
    openedIssues?: readonly (ObservedOpenedIssueRead & { since: string })[];
    forge: SourceForgeReader;
    pinnedRead: PinnedReadOf;
  }): Promise<SourceObservationInput>;
}

export type WebhookSourcePluginFactory = (input: {
  sourceInstanceId: string;
  config: unknown;
  /**
   * The host takes no deliveries and never calls `receive`, so the plugin must not require
   * its receiving secret.
   */
  observingOnly?: true;
}) => WebhookSourcePlugin | Promise<WebhookSourcePlugin>;

/**
 * The store's answer to an observed acceptance (each binding a wake with `observedItemKey`)
 * that met no wait: it records nothing, so the source's next pass reads the same state again
 * instead of replaying it, and a binding fixed since (one that dropped `item`) can use it.
 * On a source that rings, the engine then records it as `unmatched` when another event of the
 * same read has just met that wait, so it does not wake the wait again.
 */
export class ObservationMetNoWaitError extends Error {}
