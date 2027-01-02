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
import {
  type SourceReceiptAcceptance,
  sourceReceiptAcceptanceSchema,
} from './schemas/resource-start';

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
 * walk has to repeat the rule. For the same reason it is where a rejection that names no
 * `fault` gets `unnamed`: the engine's own rejections (an unknown run-as user, a wake it could
 * not resolve) never pass here.
 */
export const sourcePluginAcceptanceSchema = sourceReceiptAcceptanceSchema
  .refine(
    acceptance => acceptance.bindings.every(binding => binding.startOverrides === undefined),
    {
      message:
        "a source plugin's binding cannot choose a run config or models; only `trigger fire --config` and `--model` set them",
      path: ['bindings'],
    }
  )
  .refine(acceptance => acceptance.startIds === undefined, {
    message: 'a source plugin cannot choose the id of a start or its run',
    path: ['startIds'],
  })
  .transform(
    (acceptance): SourceReceiptAcceptance =>
      acceptance.evaluatedBindings === undefined
        ? acceptance
        : {
            ...acceptance,
            evaluatedBindings: acceptance.evaluatedBindings.map(evaluated =>
              evaluated.status === 'rejected'
                ? { ...evaluated, fault: evaluated.fault ?? { kind: 'unnamed' } }
                : evaluated
            ),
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
  /** The commit a wait about a branch counts from (`since_commit`), or null when it names none. */
  sinceCommit: string | null;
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
   * The wait's deadline has passed; the poll still reads it because its binding's
   * `wake.readPastDeadline` says so. Not set when a delivery named the wait: its event is not late
   * to read. A plugin reads it only for a binding whose event no webhook carries, such as settled
   * checks; the others keep their cutoff at the deadline.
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

const readRepoSchema = z.object({ host: z.string().min(1), path: z.string().min(1) }).strict();

/** One label a binding of a source starts on: the open issues and pull requests carrying it are listed. */
export interface ObservedLabelRead {
  bindingId: string;
  repo: { host: string; path: string };
  label: string;
  /**
   * The logins the binding admits as the label's adder, when it admits only some (none, when
   * empty), for reports. The plugin's match decides; the engine never filters by it.
   */
  labellers?: readonly string[];
}

/** One binding a source starts on newly opened issues of one repository. */
export interface ObservedOpenedIssueRead {
  bindingId: string;
  repo: { host: string; path: string };
}

/** A binding no observe read serves, with why. */
export interface UnservedBinding {
  bindingId: string;
  reason: string;
}

/**
 * What a user chose about a binding, kept apart from the binding a pack generates so that a
 * new version of the pack's part leaves it as it was. Strict: a misspelled `labellers` that
 * was ignored would let anyone start work. A plugin applies each setting it is given, or
 * refuses the binding.
 */
export const eventBindingSettingsSchema = z
  .object({
    /** The label that starts the binding, in place of the one its selector names. */
    label: z.string().min(1).optional(),
    /** The logins that alone may start the binding by adding its label. */
    labellers: z.array(z.string().min(1)).min(1).optional(),
  })
  .strict();
export type EventBindingSettings = z.infer<typeof eventBindingSettingsSchema>;

/**
 * A binding as the host hands it to the plugin. The host reads `bindingId` from it and, when the
 * source observes, `hostId`: that is a host the install drains, so a plugin records the starts
 * of the binding on it. The rest is the plugin's to check.
 */
export interface ConfiguredBinding {
  binding: Readonly<Record<string, unknown>> & { bindingId: string };
  settings?: EventBindingSettings;
}

const bindingProblemSchema = z.object({ path: z.string(), message: z.string().min(1) }).strict();
/** Why a plugin refuses a binding: the field, by its dotted path in the file, and what is wrong. */
export type BindingProblem = z.infer<typeof bindingProblemSchema>;

/** An observe read that serves a binding. */
const bindingReadSchema = z.discriminatedUnion('kind', [
  z
    .object({
      kind: z.literal('label'),
      repo: readRepoSchema,
      label: z.string().min(1),
      labellers: z.array(z.string().min(1)).optional(),
    })
    .strict(),
  z.object({ kind: z.literal('opened-issues'), repo: readRepoSchema }).strict(),
  /** What each open wait the binding wakes names. */
  z.object({ kind: z.literal('wait') }).strict(),
]);
export type SourceBindingRead = z.infer<typeof bindingReadSchema>;

/**
 * What a plugin says of one of its bindings, fixed when it loads: refused, or what it starts
 * and how its events arrive. The engine reads nothing else of a binding, so the label and
 * opened-issue reads it makes, the waits it reports overdue and what `archon event list`
 * shows all come from here.
 */
export const sourceBindingDescriptionSchema = z.union([
  z
    .object({ bindingId: z.string().min(1), refused: z.array(bindingProblemSchema).min(1) })
    .strict(),
  z
    .object({
      bindingId: z.string().min(1),
      /** The kind of event that starts it, in the plugin's own word. */
      event: z.string().min(1),
      /** The repository its events come from, when it names one. */
      repo: readRepoSchema.optional(),
      workflow: z.string().min(1),
      /** The checkout its runs launch in, which says which project it serves. */
      cwd: z.string().min(1),
      /** The observe reads that serve it on a source that observes; empty when none does. */
      reads: z.array(bindingReadSchema),
      /**
       * Whether a verified delivery starts it by itself. Both can hold: a read serves a label's
       * add while a delivery serves its removal.
       */
      delivered: z.boolean(),
      /** Why no read serves it; set when `reads` is empty. */
      unserved: z.string().min(1).optional(),
      /**
       * The wait it wakes. With `readPastDeadline`, its waits are still read after their
       * deadline, for as long as they stay open: no webhook delivers their event, so a late
       * event can only be read. Every other wait stops being read at its deadline.
       */
      wake: z
        .object({
          workflow: z.string().min(1),
          wait: z.string().min(1),
          readPastDeadline: z.literal(true).optional(),
        })
        .strict()
        .optional(),
    })
    .strict(),
]);
export type SourceBindingDescription = z.infer<typeof sourceBindingDescriptionSchema>;
/** A binding the plugin accepted, as it describes it. */
export type DescribedBinding = Exclude<SourceBindingDescription, { refused: unknown }>;

/** See `WebhookSourcePlugin.bells`. */
export const sourceBellsSchema = z
  .object({ remoteAliases: z.record(z.string(), z.string()) })
  .strict();

/**
 * The forge reads a source may make while it observes. Each refuses what nothing passed to
 * the same call names: a commit a wait is about; a branch a wait is about, since no other
 * commit than the one that wait counts from; a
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
   * requires; with `sinceCommit`, those on the newest commit since that one that decides the
   * branch. `revision` on the answer is the commit that was read.
   */
  branchChecks(input: {
    remote: string;
    branch: string;
    sinceCommit?: string;
  }): Promise<CommitChecksObservation>;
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
    /**
     * Waits this source binds but none of its bindings can meet as things stand, with why: the
     * operator is told that the wait cannot end. One that a later event can meet is not listed.
     */
    unserved: z.array(z.object({ wait: observedWaitSchema, reason: z.string().min(1) }).strict()),
    /**
     * Events a binding could not start on, such as one that lacks a mapped field. They are only
     * reported: a later event can still meet the wait. A plugin sends it only when there is one,
     * as an engine that predates it refuses an observation that carries it.
     */
    rejected: z
      .array(z.object({ wait: observedWaitSchema, reason: z.string().min(1) }).strict())
      .default([]),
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
    openedIssueFailures: z
      .array(z.object({ bindingId: z.string().min(1), reason: z.string().min(1) }).strict())
      .default([]),
    /**
     * Delivery ids among `acceptances` whose observed state is delivered at most once per item
     * and binding (such as `checks.settled` at a commit). When the engine sees one as a replay
     * for an open wait that nothing else in the same pass meets, that wait closes at once with
     * a reason instead of staying open until its deadline.
     */
    closeOnReplay: z.array(z.string().min(1)).default([]),
  })
  .strict();
export type SourceObservation = z.infer<typeof sourceObservationSchema>;

/**
 * What a plugin's `observe` returns: `openedIssueFailures` only when the engine passed
 * `openedIssues`, and `rejected` or `closeOnReplay` only when it has one, so an engine
 * that predates them still parses the result.
 */
export type SourceObservationInput = Omit<
  SourceObservation,
  'openedIssueFailures' | 'rejected' | 'closeOnReplay'
> &
  Partial<Pick<SourceObservation, 'openedIssueFailures' | 'rejected' | 'closeOnReplay'>>;

/** The data of `WebhookSourcePlugin.kept`; a header's name is as a request holds it, in lower case. */
export const sourceKeptHeadersSchema = z.array(z.string().regex(/^[^A-Z]+$/, 'Use lower case'));

/**
 * What Archon keeps of a message a binding refused (`WebhookSourcePlugin.kept`): the body and
 * the headers its source named. Both are the sender's content, so neither is ever logged or shown.
 */
export type KeptSourceMessage = Pick<WebhookSourceRequest, 'body' | 'headers'>;

export interface WebhookSourcePlugin {
  receive(request: WebhookSourceRequest): Promise<WebhookSourceResult>;
  /**
   * Present when this source can map a message again that it verified on arrival, so Archon keeps
   * the ones a binding refused until they are started or withdrawn. `headers` names the headers
   * the mapping reads; no other is stored, so leave out every signature. `map` returns the
   * acceptance `receive` returned, by the bindings as they are now, under the same delivery id
   * and digest. It checks no signature and needs no receiving secret.
   */
  readonly kept?: {
    readonly headers: readonly string[];
    map(message: WebhookSourceRequest): Promise<SourceReceiptAcceptance>;
  };
  /**
   * What each binding the host handed over starts and how it is served, or why it is refused.
   * A binding with no description still runs as the plugin runs it, and every report lists it
   * as not described.
   */
  readonly bindings?: readonly SourceBindingDescription[];
  /**
   * Present when this source takes deliveries and leaves some of its bindings to its observe
   * reads: its deliveries then name `changes`, and on a source without `observe` the engine
   * refuses the bindings a read serves. `remoteAliases` are the addresses the forge declares for its hosts, by which a
   * wait's project is matched with a change's repository.
   */
  readonly bells?: Readonly<z.infer<typeof sourceBellsSchema>>;
  /**
   * Why a source that could ring has no `bells` as it is configured, and what to change, for
   * `archon event list` to say of each binding a read serves.
   */
  readonly noBells?: string;
  /**
   * The events the reads it is handed show: for the state the open waits name, and for the
   * open issues carrying a label in `labels`. The engine hands on every open wait and declared
   * read when the source's interval has passed, and only those a delivery's `changes` name, or
   * a wait that just opened, in between. A wait that names no binding of this source gets no
   * entry; one that none of its bindings can meet is `unserved`, with why. `labels` holds only
   * reads this source described. A read's `seenSince` is when the engine first saw it, or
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
  /** The source's own configuration. It holds no bindings. */
  config: unknown;
  /** The source's bindings; the plugin leaves out each one it describes as refused. */
  bindings: readonly ConfiguredBinding[];
  /**
   * The host takes no deliveries and never calls `receive`, so the plugin must not require
   * its receiving secret. It may still call `kept.map`.
   */
  observingOnly?: true;
}) => WebhookSourcePlugin | Promise<WebhookSourcePlugin>;

/**
 * A plugin module's optional `splitConfig` export: the configuration a hand-written sources
 * file held, bindings inside it, as the config and the bindings the host now passes apart.
 * Only `archon event move` calls it. The split keeps every binding's id and what it matches.
 */
export type SplitSourceConfig = (config: unknown) => {
  config: unknown;
  bindings: ConfiguredBinding[];
};

/**
 * The store's answer to an observed acceptance (each binding a wake with `observedItemKey`)
 * that met no wait: it records nothing, so the source's next pass reads the same state again
 * instead of replaying it, and a binding fixed since (one that dropped `item`) can use it.
 * On a source that rings, the engine then records it as `unmatched` when another event of the
 * same read has just met that wait, so it does not wake the wait again.
 */
export class ObservationMetNoWaitError extends Error {}
