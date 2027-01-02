import { z } from 'zod';
import { pluginMetadataSchema, repoRefSchema } from '@archon/forge';
import { isJsonPointer } from '../json-pointer';
import { jsonValueSchema } from '../output-ref';
import {
  asksSettledInputSourceSchema,
  entryReadsNeedLinkedItems,
  linkedReadsNoItemAnswers,
  runEndedInputSourceSchema,
  runFailedInputSourceSchema,
  wakeInputSourceSchema,
} from './binding-input-source';
import { refineWatched, watchedTriggerShape, withChosenClock } from './watched-trigger';
import { itemLinkKindSchema } from './item-link';
import { itemMappingSchema } from './item-mapping';
import { queuedItemRoleSchema } from './item-role';
import { isoTime } from '@archon/provider-contract/iso-time';
import { itemWaitAboutSchema, itemWaitSubjectSchema } from './item-wait';
import { orderEntrySchema, refineOrder } from './order-entry';
import { startOverridesField } from './start-overrides';
import { bindingSourceSchema, handoffRefusalSchema } from './run-metadata';
import { mappingFaultSchema } from './mapping-fault';
import { sourceRefusalRouteSchema } from './refusal-route';
import { attentionOptionSchema } from './wait-node';
import { itemKeySchema } from './workflow-run';
import { preparationRetrySchema } from './preparation-retry';
import { preparedWorkflowLaunchSchema } from './prepared-launch';
import { eventDerivedIntentMask } from './event-derived-intent';
import { checkoutHandoffSchema, checkoutPrSchema, type CheckoutHandoff } from './start-checkout';
import { triggerProvenanceSchema } from './trigger-provenance';
import { declaredCapacitySchema, notProviderResource, resourceNameSchema } from './resource-name';
export { PROVIDER_RESOURCE_PREFIX, resourceNameSchema } from './resource-name';

export {
  preparedWorkflowLaunchSchema,
  type PreparedWorkflowLaunch,
  ADMISSION_CHECKOUT_GUARD_METADATA_KEY,
  AdmissionMetadataError,
  admissionMetadata,
  readAdmissionCheckoutGuard,
} from './prepared-launch';

/** Run metadata key naming the receipt binding that requested a resource start. */
export const RESOURCE_START_METADATA_KEY = 'resource_start';
export const resourceStartReceiptOriginSchema = z.object({
  receiptId: z.string().uuid(),
  bindingId: z.string().min(1),
});
export type ResourceStartRunMetadata = z.infer<typeof resourceStartReceiptOriginSchema>;

/** The receipt and binding that requested this run's start, from its `resource_start` metadata. */
export function readResourceStartOrigin(
  metadata: Readonly<Record<string, unknown>> | undefined
): ResourceStartRunMetadata | undefined {
  const origin = resourceStartReceiptOriginSchema.safeParse(
    metadata?.[RESOURCE_START_METADATA_KEY]
  );
  return origin.success ? origin.data : undefined;
}

/**
 * The receipt that requested this run's start, from its `resource_start` metadata.
 * Attribution only: a missing or malformed origin reads as no receipt.
 */
export function readResourceStartReceiptId(
  metadata: Readonly<Record<string, unknown>> | undefined
): string | undefined {
  return readResourceStartOrigin(metadata)?.receiptId;
}

/**
 * `sourceActor.source` of a receipt that `archon trigger fire` accepted from inside a
 * run: `id` is that run and `display` the node path. Provenance only; the started run
 * still acts as its binding's run-as user.
 */
export const RUN_SOURCE_ACTOR = 'archon-run';

/**
 * `sourceActor.source` of a receipt a timer, a clock rule or an attention rule caused: `id` is the
 * binding id. A binary from before it reads such a start as any other receipt's.
 */
export const TIMER_SOURCE_ACTOR = 'archon-timer';

/**
 * `sourceActor.source` of a receipt the end of a run caused (a run-ended binding): `id`
 * is the ended run and `display` the outcome it completed with, when that is not empty.
 */
export const RUN_ENDED_SOURCE_ACTOR = 'archon-run-ended';

/**
 * `sourceActor.source` of a receipt a run's failure caused (a run-failed binding): `id` is
 * the failed run.
 */
export const RUN_FAILED_SOURCE_ACTOR = 'archon-run-failed';

/**
 * `sourceActor.source` of a receipt the settlement of a run's asks caused (an
 * asks-settled binding): `id` is the run that left the asks and `display` how the set
 * settled, `answered` or `withdrawn`.
 */
export const ASKS_SETTLED_SOURCE_ACTOR = 'archon-asks-settled';

/**
 * `sourceActor.source` of a receipt a used-up start limit caused (a limit-used-up binding):
 * `id` is the causing run's id (or empty when none) and `display` is the limit's name.
 */
export const LIMIT_USED_UP_SOURCE_ACTOR = 'archon-limit-used-up';

/**
 * `sourceInstanceId` and `sourceActor.source` of a receipt `archon workflow restart` wrote:
 * `id` is the run it starts again. Its one binding is `RESTART_BINDING_ID`, and what the
 * start takes from that run's record rides in `startOverrides`.
 */
export const RESTART_SOURCE_ACTOR = 'archon-restart';

/** The binding id of the one start a restart's receipt records. */
export const RESTART_BINDING_ID = 'restart';

/** As the restart pair, for `runStart`: its actor's `id` is the receipt's own id. */
export const OPERATOR_START_SOURCE_ACTOR = 'archon-operator-start';
export const OPERATOR_START_BINDING_ID = 'operator-start';

const ON_SOURCE_ACTORS: Record<OnKind, string> = {
  runEnded: RUN_ENDED_SOURCE_ACTOR,
  runFailed: RUN_FAILED_SOURCE_ACTOR,
  asksSettled: ASKS_SETTLED_SOURCE_ACTOR,
  limitUsedUp: LIMIT_USED_UP_SOURCE_ACTOR,
};

/**
 * The `on` form whose start a receipt's source actor names, or none for another cause. A
 * start with one has a recorded run: `archon start retry` rebuilds it from its trigger file.
 */
export function formOfSource(source: string | undefined): OnKind | undefined {
  return ON_KINDS.find(kind => ON_SOURCE_ACTORS[kind] === source);
}

/**
 * What caused a start, read from its receipt's source actor: a run that ended, the asks a
 * run left settling, a node that fired, an operator's restart or start, a timer, clock or
 * attention rule, or another source (a webhook, an operator's fire).
 */
export const startCauseSchema = z.discriminatedUnion('kind', [
  /** `sourceInstanceId` is the run-ended arrow that started the run (see `pack-graph`). */
  z.object({ kind: z.literal('run_ended'), runId: z.string(), sourceInstanceId: z.string() }),
  z.object({ kind: z.literal('run_failed'), runId: z.string(), sourceInstanceId: z.string() }),
  z.object({ kind: z.literal('asks_settled'), runId: z.string() }),
  z.object({
    kind: z.literal('limit_used_up'),
    limit: z.string(),
    runId: z.string().nullable(),
    sourceInstanceId: z.string(),
  }),
  z.object({ kind: z.literal('run_fired'), runId: z.string(), node: z.string().nullable() }),
  /** `archon workflow restart` started run `runId` again from its record. */
  z.object({ kind: z.literal('restart'), runId: z.string() }),
  z.object({ kind: z.literal('operator_start') }), // an operator's `runStart`
  /** The timer, clock or attention rule `sourceInstanceId` and the start's binding name together. */
  z.object({ kind: z.literal('timer'), receiptId: z.string(), sourceInstanceId: z.string() }),
  z.object({ kind: z.literal('receipt'), receiptId: z.string(), sourceInstanceId: z.string() }),
]);
export type StartCause = z.infer<typeof startCauseSchema>;

/**
 * Why a listed run started, for a run a binding started: the binding from its
 * `resource_start` metadata and the cause from its start receipt (`startCause`). `cause` is
 * null when the receipt is gone or its source actor does not read. Display only: nothing
 * that admits, queues or receipts a start reads it.
 */
export const runStartOriginSchema = z.object({
  bindingId: z.string().min(1),
  cause: startCauseSchema.nullable(),
});
export type RunStartOrigin = z.infer<typeof runStartOriginSchema>;

export function startCause(receipt: {
  id: string;
  sourceInstanceId: string;
  sourceActor: SourceReceiptInput['sourceActor'];
}): StartCause {
  const actor = receipt.sourceActor;
  if (actor?.source === RUN_ENDED_SOURCE_ACTOR)
    return { kind: 'run_ended', runId: actor.id, sourceInstanceId: receipt.sourceInstanceId };
  if (actor?.source === RUN_FAILED_SOURCE_ACTOR)
    return { kind: 'run_failed', runId: actor.id, sourceInstanceId: receipt.sourceInstanceId };
  if (actor?.source === ASKS_SETTLED_SOURCE_ACTOR) return { kind: 'asks_settled', runId: actor.id };
  if (actor?.source === LIMIT_USED_UP_SOURCE_ACTOR)
    return {
      kind: 'limit_used_up',
      limit: actor.display ?? '',
      runId: actor.id === '' || actor.id === 'no-run' ? null : actor.id,
      sourceInstanceId: receipt.sourceInstanceId,
    };
  if (actor?.source === RUN_SOURCE_ACTOR)
    return { kind: 'run_fired', runId: actor.id, node: actor.display ?? null };
  if (actor?.source === RESTART_SOURCE_ACTOR) return { kind: 'restart', runId: actor.id };
  if (actor?.source === OPERATOR_START_SOURCE_ACTOR) return { kind: 'operator_start' };
  if (actor?.source === TIMER_SOURCE_ACTOR)
    return { kind: 'timer', receiptId: receipt.id, sourceInstanceId: receipt.sourceInstanceId };
  return { kind: 'receipt', receiptId: receipt.id, sourceInstanceId: receipt.sourceInstanceId };
}

/** The run and node that requested a start, or null when the source was not a run. */
export function requestingRun(
  actor: SourceReceiptInput['sourceActor']
): { runId: string; nodePath: string | null } | null {
  return actor?.source === RUN_SOURCE_ACTOR
    ? { runId: actor.id, nodePath: actor.display ?? null }
    : null;
}

export const resourceStartOverlapSchema = z.enum(['skip', 'queue']);
export const startBindingPreparationStatusSchema = z.enum([
  'pending',
  'preparing',
  'failed',
  'rejected',
  'unmatched',
  'complete',
]);
export type StartBindingPreparationStatus = z.infer<typeof startBindingPreparationStatusSchema>;
/**
 * A binding an owner may claim for preparation: not yet prepared, and held by nobody. Nothing
 * writes `failed` any more, but a row an older binary wrote stays claimable.
 */
export const CLAIMABLE_START_BINDING_STATUSES: readonly StartBindingPreparationStatus[] =
  startBindingPreparationStatusSchema.extract(['pending', 'failed']).options;
/** A binding whose start is still owed: claimable, or claimed and being prepared now. */
export const OWED_START_BINDING_STATUSES: readonly StartBindingPreparationStatus[] = [
  ...CLAIMABLE_START_BINDING_STATUSES,
  startBindingPreparationStatusSchema.enum.preparing,
];
export const sourceReceiptOutcomeSchema = z.enum([
  'matched',
  'unmatched',
  'unsupported',
  'malformed',
]);

export const resourceStartIntentSchema = z
  .object({
    resource: resourceNameSchema,
    /** What the start declares; omitted, its slot keeps the one it recorded (`recordedResourceCapacity`). */
    capacity: declaredCapacitySchema.optional(),
    hostId: z.string().trim().min(1),
    overlap: resourceStartOverlapSchema,
    launch: preparedWorkflowLaunchSchema,
    receipt: resourceStartReceiptOriginSchema.optional(),
  })
  .strict();
export type ResourceStartIntent = z.infer<typeof resourceStartIntentSchema>;

/** What a queued or skipped start waits behind: a run holding the slot, or a request ahead. */
export const resourceBlockerSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('run'), id: z.string().uuid() }),
  z.object({ kind: z.literal('request'), id: z.string().uuid() }),
]);
export const resourceStartDispositionSchema = z.discriminatedUnion('status', [
  z.object({
    status: z.literal('admitted'),
    requestId: z.string().uuid(),
    runId: z.string().uuid(),
  }),
  z.object({
    status: z.literal('queued'),
    requestId: z.string().uuid(),
    blocker: resourceBlockerSchema,
  }),
  z.object({
    status: z.literal('skipped'),
    requestId: z.string().uuid(),
    blocker: resourceBlockerSchema,
  }),
]);
/**
 * A start on an item still waiting for capacity, as the item read lists it. What it waits
 * behind is `ahead`: the queued starts of the same resource and host ahead of it in queue
 * order (`queueRankSchema`, each rank oldest first), read when the item is read;
 * at 0 it waits for a free slot on `resource`. A drain admits one host's requests in queue
 * order. It is not a promise; a start whose checkout is held is passed over. The blocker a
 * request recorded when it queued is not listed: drains do not refresh it.
 * `workflow` is null when the stored launch does not read.
 */
export const queuedItemStartSchema = z.object({
  requestId: z.string(),
  workflow: z.string().nullable(),
  role: queuedItemRoleSchema,
  resource: z.string(),
  hostId: z.string(),
  queuedAt: z.string().datetime(),
  ahead: z.number().int().nonnegative(),
  /**
   * The first request queued ahead of it whose stored launch does not read, or null: admission
   * keeps queue order, so nothing behind that request is admitted until it is withdrawn.
   */
  blockedBy: z.string().nullable(),
});
export type QueuedItemStart = z.infer<typeof queuedItemStartSchema>;
export const resourceStartRequestStatusSchema = z.union([
  ...resourceStartDispositionSchema.options.map(option => option.shape.status),
  z.literal('withdrawn'),
]);
export type ResourceStartDisposition = z.infer<typeof resourceStartDispositionSchema>;

export const sourceReceiptInputSchema = z
  .object({
    id: z.string().uuid(),
    sourceInstanceId: z.string().min(1),
    deliveryId: z.string().min(1).nullable(),
    contentDigest: z.string().min(1),
    receivedAt: isoTime(),
    occurredAt: isoTime().nullable(),
    sourceActor: z
      .object({
        source: z.string().min(1),
        id: z.string().min(1),
        display: z.string().min(1).optional(),
      })
      .nullable(),
    /** The item this start is for. Every run the receipt starts belongs to it. */
    itemKey: itemKeySchema.optional(),
    /** Give `itemKey` priority when the receipt is first accepted (`trigger fire --priority`). */
    priority: z.literal(true).optional(),
    /** The refused receipt this one retries (`archon start retry`). */
    retries: z.string().uuid().optional(),
    /**
     * The file `archon trigger fire --binding` fired, and its fix. A fire's receipt has one
     * binding, so a refusal of it names this file whichever process drains it.
     */
    firedSource: bindingSourceSchema.optional(),
  })
  .strict();
export type SourceReceiptInput = z.infer<typeof sourceReceiptInputSchema>;

export { itemMappingSchema, type ItemMapping, mappedItemKey } from './item-mapping';

export {
  checkoutHandoffSchema,
  type CheckoutHandoff,
  endedCheckoutSchema,
  type EndedCheckout,
  CHECKOUT_HANDOFF_METADATA_KEY,
  checkoutHandoffRunMetadataSchema,
  type CheckoutHandoffRunMetadata,
  readCheckoutHandoff,
  checkoutPrSchema,
  PR_HEAD_METADATA_KEY,
  prHeadRunMetadataSchema,
  type PrHeadRunMetadata,
  readPrHead,
  ASKS_CHECKOUT_METADATA_KEY,
  asksCheckoutSchema,
  type AsksCheckout,
  asksCheckoutMetadata,
  readAsksCheckout,
} from './start-checkout';

/** See `wake` on `resourceStartBindingIntentSchema`. */
export const bindingWakeSchema = z
  .object({
    workflowName: z.string().min(1),
    wait: z.string().min(1),
    about: itemWaitAboutSchema,
    subject: itemWaitSubjectSchema.optional(),
    repo: repoRefSchema.optional(),
    remoteAliases: pluginMetadataSchema.shape.remoteAliases,
    /** The item an observation of the wait is for, apart from any item the binding maps. */
    observedItemKey: z.string().min(1).optional(),
    input: z.string().min(1).optional(),
    inputs: z.record(z.string().min(1), wakeInputSourceSchema).optional(),
    checkout: z.literal('waiting-run').optional(),
  })
  .strict();
export type BindingWake = z.infer<typeof bindingWakeSchema>;

/**
 * `limit` on a binding: how many starts it may make on one item, counted under `name`.
 * Only admitted starts and queued ones (a reserved start) count; a skipped, refused or
 * withdrawn start does not. Every file of one pack binding shares the name, so they share
 * one count. When a run of `resetOn` completes on the item the count starts again; without
 * it the count never resets by itself. An asks-settled binding that `grants` the name
 * allows one more start on that item each time it starts.
 */
export const startLimitSchema = z
  .object({
    name: z.string().min(1),
    starts: z.number().int().positive(),
    resetOn: z.string().min(1).optional(),
  })
  .strict();
export type StartLimit = z.infer<typeof startLimitSchema>;

export const resourceStartBindingIntentSchema = z
  .object({
    bindingId: z.string().min(1),
    bindingRevision: z.string().min(1).nullable(),
    hostId: z.string().min(1),
    runAsUserId: z.string().min(1),
    resource: z.string().min(1).refine(notProviderResource.check, notProviderResource.message),
    /** Omitted, the start takes its workflow's declared capacity, else declares none. */
    capacity: declaredCapacitySchema.optional(),
    overlap: resourceStartOverlapSchema,
    launch: z
      .object({
        cwd: z.string().min(1),
        workflowName: z.string().min(1),
        inputs: z.record(z.string(), jsonValueSchema),
        discoveryCwd: z.string().min(1).optional(),
        configSource: z.string().min(1).optional(),
        isolation: z.discriminatedUnion('kind', [
          z.object({ kind: z.literal('default') }).strict(),
          z.object({ kind: z.literal('in-place') }).strict(),
          z
            .object({
              kind: z.literal('worktree'),
              branch: z.string().min(1).optional(),
              fromBranch: z.string().min(1).optional(),
              baseOverride: z.string().min(1).optional(),
            })
            .strict(),
        ]),
      })
      .strict(),
    /**
     * Inputs a source copied from its event, kept apart from the operator's literal
     * `launch.inputs` and overriding them on a name clash. Preparation hands these only to
     * a workflow that declares them, so untrusted event content never fills the
     * passthrough of a workflow without `inputs:`. Operator configs omit this field. The
     * SQL store never writes it into the `intent` column, which older binaries parse
     * strictly; see `storableIntent` in core's start-receipt-writes.
     */
    eventInputs: z.record(z.string(), jsonValueSchema).optional(),
    /**
     * The item a source plugin's binding mapped from its event, for this binding's start
     * only, since one receipt can start several bindings. A receipt that names its own
     * `itemKey` leaves this unset. Like `eventInputs`, the SQL store keeps it out of the
     * `intent` column.
     */
    itemKey: itemKeySchema.optional(),
    /**
     * The checkout a run-ended binding with `checkout: "ended-run"`, an asks-settled
     * binding with `checkout: "asking-run"` or a wake binding with `checkout: "waiting-run"`
     * hands the started run, recorded when the ended, asking or waiting run completed. Preparation decides the lane from it, not from
     * `launch.isolation`, which names the branch only for older binaries. Operator configs
     * omit this field. The SQL store never writes it into the `intent` column; see
     * `storableIntent` in core's start-receipt-writes.
     */
    checkoutFrom: checkoutHandoffSchema.optional(),
    /**
     * The pull request a `checkout: pr-head` binding's event, or a `runStart`'s `pullRequest`,
     * names. Preparation reads the head through the forge's `pr.head` and records it as the
     * run's `pr_head`; a forge that cannot answer refuses the start. Binding files omit this
     * field, and the SQL store keeps it out of the `intent` column (`checkout_pr`).
     */
    checkoutPr: checkoutPrSchema.optional(),
    /**
     * A source plugin's binding that wakes waiting work: the open wait `wait` a run of
     * `workflowName` left, on an item of the project this binding launches in, whose `about` is
     * exactly this `about`, in the same form (a branch meets only a branch), and whose `subject` is
     * the event's: an event about another subject at the same commit, or one that names none (a
     * check), meets no wait that names one. `repo` is the event's repository: a remote of the
     * launch checkout must point there, also through one of `remoteAliases`, as its forge's plugin
     * declares them. With `itemKey`, the item the event names, only a wait on that item matches,
     * and that one also when it names no subject. With `observedItemKey`, only the wait on the item
     * an observation was for matches. The store resolves the wake in the transaction that accepts
     * the receipt: a match closes the set as met and the binding starts on the wait's item, with
     * the met wait as event input `input` when set; anything else is recorded as not started.
     * `inputs` maps event inputs from that run's own inputs and the item's answers, and `checkout:
     * "waiting-run"` sets `checkoutFrom` to the checkout that run recorded when it completed; one
     * that cannot be read refuses the start and leaves the wait open. Never stored in `intent`.
     */
    wake: bindingWakeSchema.optional(),
    /**
     * How many times this binding may start its stage on one item; see `startLimitSchema`.
     * A binding without it starts as often as it matches. Admission counts and refuses, in
     * the transaction that admits. The SQL store keeps it out of the `intent` column, which
     * older binaries parse strictly; see `storableIntent` in core's start-receipt-writes.
     */
    limit: startLimitSchema.optional(),
    /**
     * The name of a `limit` this binding's start raises by one on its item, once the start
     * is admitted. Only an asks-settled binding grants: the answer that settles the asks is
     * how an operator allows one more round. Kept out of the `intent` column like `limit`.
     */
    grants: z.string().min(1).optional(),
    ...startOverridesField,
  })
  .strict();
export type ResourceStartBindingIntent = z.infer<typeof resourceStartBindingIntentSchema>;

/**
 * `binding` handing its started run `handoff`, the checkout another run left, or unchanged
 * without one. `launch.isolation` names the branch for an older binary, which reads no
 * hand-off: it runs the stage on that branch or fails to check it out, never on the base
 * branch.
 */
export function withCheckoutFrom<T extends Pick<ResourceStartBindingIntent, 'launch'>>(
  binding: T,
  handoff: CheckoutHandoff | undefined
): T & { checkoutFrom?: CheckoutHandoff } {
  if (handoff === undefined) return binding;
  return {
    ...binding,
    launch: { ...binding.launch, isolation: { kind: 'worktree' as const, branch: handoff.branch } },
    checkoutFrom: handoff,
  };
}

/**
 * A binding refused at start because its pack's forge needs cannot be met: the pack and
 * each remote's reason and remedy. Older binaries read this stored shape, so `reason` is a
 * string, not the engine's union, and unknown keys are stripped rather than refused.
 */
const forgeRefusalFailureSchema = z.object({
  /** The git remote's name, never its URL: a URL can carry a credential. */
  remote: z.string().optional(),
  reason: z.string(),
  message: z.string(),
  /** The declared capabilities the plugin does not advertise. */
  unsupported: z.array(z.string()).readonly().optional(),
  /** The operator's next step, from the plugin or forge, or the engine's own. */
  remedy: z.string().optional(),
});
export type ForgeRefusalFailure = z.infer<typeof forgeRefusalFailureSchema>;

export const forgeRefusalSchema = z.object({
  pack: z.string(),
  failures: z.array(forgeRefusalFailureSchema).readonly(),
});
export type ForgeRefusal = z.infer<typeof forgeRefusalSchema>;

/** A receipt binding as stores report it, without any store's own bookkeeping. */
export const startBindingInspectionSchema = z.object({
  receiptId: z.string(),
  bindingId: z.string(),
  bindingRevision: z.string().nullable(),
  hostId: z.string().nullable(),
  status: startBindingPreparationStatusSchema,
  ownerId: z.string().nullable(),
  error: z.string().nullable(),
  /** Set while the start waits for, or is in, another preparation after one that failed (`error`). */
  retry: preparationRetrySchema.nullable().default(null),
  forgeRefusal: forgeRefusalSchema.nullable().default(null),
  intent: resourceStartBindingIntentSchema.nullable(),
});

const sourceReceiptAcceptanceBaseSchema = z
  .object({
    receipt: sourceReceiptInputSchema,
    reason: z.string().optional(),
    /**
     * How the source brings this event back (`SourceRefusalRoute`), recorded on each binding
     * rejected before its start was recorded: by the source while mapping the event, or by the
     * engine for its run-as user or while resolving its wake.
     */
    route: sourceRefusalRouteSchema.optional(),
    /**
     * The id a start and its run get, by binding id, given by a caller that must know it before
     * the start is recorded. A binding without one gets a new id (`newStartIds`).
     */
    startIds: z.record(z.string(), z.uuid()).optional(),
    evaluatedBindings: z
      .array(
        z
          .object({
            bindingId: z.string().min(1),
            bindingRevision: z.string().min(1).nullable(),
            status: startBindingPreparationStatusSchema.extract(['unmatched', 'rejected']),
            reason: z.string(),
            refused: handoffRefusalSchema.optional(),
            /** The item the binding maps the event to, when it got that far before refusing. */
            itemKey: z.string().min(1).optional(),
            /** Why the rule could not take a rejected event, as its source or admission names it. */
            fault: mappingFaultSchema.optional(),
            /** The start it would have made, without its event inputs, to name and place it. */
            intent: resourceStartBindingIntentSchema.optional(),
          })
          .strict()
      )
      .optional(),
  })
  .strict();

export const sourceReceiptAcceptanceSchema = z
  .discriminatedUnion('outcome', [
    sourceReceiptAcceptanceBaseSchema.extend({
      outcome: sourceReceiptOutcomeSchema.extract(['matched']),
      bindings: z.tuple([resourceStartBindingIntentSchema]).rest(resourceStartBindingIntentSchema),
    }),
    sourceReceiptAcceptanceBaseSchema.extend({
      outcome: sourceReceiptOutcomeSchema.exclude(['matched']),
      bindings: z.tuple([]),
    }),
  ])
  .superRefine((acceptance, context) => {
    const seen = new Set<string>();
    for (const [index, binding] of acceptance.bindings.entries()) {
      if (seen.has(binding.bindingId)) {
        context.addIssue({
          code: 'custom',
          path: ['bindings', index, 'bindingId'],
          message: 'Duplicate binding ID',
        });
      }
      seen.add(binding.bindingId);
      if (acceptance.receipt.itemKey !== undefined && binding.itemKey !== undefined) {
        context.addIssue({
          code: 'custom',
          path: ['bindings', index, 'itemKey'],
          message: 'A binding names its item only when its receipt names none',
        });
      }
      if (binding.wake !== undefined && acceptance.receipt.itemKey !== undefined) {
        context.addIssue({
          code: 'custom',
          path: ['bindings', index, 'wake'],
          message: 'A binding that wakes a wait names its item on the binding, not the receipt',
        });
      }
    }
    for (const [index, binding] of (acceptance.evaluatedBindings ?? []).entries()) {
      if (seen.has(binding.bindingId)) {
        context.addIssue({
          code: 'custom',
          path: ['evaluatedBindings', index, 'bindingId'],
          message: 'Duplicate binding ID',
        });
      }
      seen.add(binding.bindingId);
    }
  });
export type SourceReceiptAcceptance = z.infer<typeof sourceReceiptAcceptanceSchema>;

/**
 * `on.runEnded.linked`: the stage starts on the items the ended run's item is linked to
 * (the holders), not on that item. `kind` names the link and `holder` the end of it the
 * started item is on; the ended run's item is on the other end. An order whose members are
 * `part_of` it uses `holder: 'to'`; an item that `depends_on` another uses
 * `holder: 'from'`. The engine gives the kind no meaning: the file names both the kind and
 * the end. Only links active when the run completes count. Without `items` every holder
 * starts, with the same inputs. `items` points into the ended run's result at a list of
 * item keys or objects with a string `key`; only those holders start, each reading its own
 * entry through `{ entry: <pointer> }` (see `namedLinkedStart` in core for the refusals).
 */
export const runEndedLinkedSchema = z
  .object({
    kind: itemLinkKindSchema,
    holder: z.enum(['from', 'to']),
    items: z.string().refine(isJsonPointer, 'Invalid JSON Pointer').optional(),
  })
  .strict();
export type RunEndedLinked = z.infer<typeof runEndedLinkedSchema>;

/**
 * The ended run's checkout is its own item's work, not the holder's. A pack's run-ended
 * binding applies the same rule to its `run_ended:`.
 */
export const linkedTakesNoCheckout = {
  check: (trigger: { linked?: unknown; checkout?: unknown }): boolean =>
    trigger.linked === undefined || trigger.checkout === undefined,
  message: {
    message: 'A linked start takes no checkout: the ended run left it for its own item',
    path: ['checkout'],
  },
};

/**
 * `on.runEnded` of a trigger file: the binding starts when a run of `workflowName`
 * completes with `outcome` on an item, in the project the binding launches in. Without
 * `linked`, the stage starts on the same item.
 */
export const runEndedTriggerSchema = z
  .object({
    workflowName: z.string().min(1),
    outcome: z.string(),
    inputs: z.record(z.string().min(1), runEndedInputSourceSchema).optional(),
    /**
     * `ended-run`: the started run works in the checkout the ended run left, on its branch
     * at the commit it ended on, or is refused naming why.
     */
    checkout: z.literal('ended-run').optional(),
    linked: runEndedLinkedSchema.optional(),
  })
  .strict()
  .refine(linkedTakesNoCheckout.check, linkedTakesNoCheckout.message)
  .refine(linkedReadsNoItemAnswers.check, linkedReadsNoItemAnswers.message)
  .refine(entryReadsNeedLinkedItems.check, entryReadsNeedLinkedItems.message);
export type RunEndedTrigger = z.infer<typeof runEndedTriggerSchema>;

/**
 * A linked run-ended start, as the completing write resolves it. Which items hold an
 * active link to the ended run's item can only be read exactly inside the transaction
 * that completes the run.
 *
 * Without `linked.items`, every holder starts: `acceptance` is the receipt for the ended
 * run, and the store sets its `id`, `itemKey` and `deliveryId` per holder. With it,
 * `named` lists the items the run named, each with its own `acceptance` (the store sets
 * its `id` and `deliveryId`) and the prebuilt `unlinked` refusal on the ended run's item
 * that the store writes instead when that item holds no such link.
 */
export type LinkedRunEndedStart = {
  link: RunEndedLinked;
  endedRunId: string;
  endedItemId: string;
} & (
  | { acceptance: SourceReceiptAcceptance }
  | {
      named: readonly {
        key: string;
        acceptance: SourceReceiptAcceptance;
        unlinked: SourceReceiptAcceptance;
      }[];
    }
);

/**
 * `on.runFailed` of a trigger file: the binding starts when a top-level run of
 * `workflowName` on an item fails while it ran, in the project the binding launches in, on
 * that item. Its start commits with the write that fails the run, once per failure, so a run
 * resumed and failed again starts it again. A failure at launch or with an unknown outcome
 * starts nothing: nothing ran, or what ran must be checked first.
 */
export const runFailedTriggerSchema = z
  .object({
    workflowName: z.string().min(1),
    inputs: z.record(z.string().min(1), runFailedInputSourceSchema).optional(),
    /** `ended-run`: the started run works in the checkout the failed run left, as for runEnded. */
    checkout: z.literal('ended-run').optional(),
  })
  .strict();
export type RunFailedTrigger = z.infer<typeof runFailedTriggerSchema>;

/**
 * `on.asksSettled` of a trigger file: the binding starts when the asks a run of
 * `workflowName` left on an item are settled, in the project the binding launches in.
 * `answered` matches a set with at least one answer, `withdrawn` one whose every ask was
 * withdrawn, `any` either.
 *
 * `option` narrows `answered` to a set whose every answered ask chose that option id, as
 * `chosenAskOption` reads it; withdrawn asks are not counted. A mixed set, or an answer
 * that chose no offered option, matches no binding with `option`. Only the id is compared,
 * never answer text, as `runEnded.outcome` compares the ended run's outcome.
 */
export const asksSettledTriggerSchema = z
  .object({
    workflowName: z.string().min(1),
    settled: z.enum(['answered', 'withdrawn', 'any']),
    option: attentionOptionSchema.shape.id.optional(),
    inputs: z.record(z.string().min(1), asksSettledInputSourceSchema).optional(),
    /**
     * `asking-run`: the started run works in the checkout the asking run left, on its
     * branch at the commit it ended on, or is refused naming why. The checkout is read
     * when the asking run completes, not when its asks settle.
     */
    checkout: z.literal('asking-run').optional(),
  })
  .strict()
  // A withdrawn ask chose nothing, so an option can only select among answers.
  .refine(trigger => trigger.option === undefined || trigger.settled === 'answered', {
    message: 'option selects on an answer, so it takes settled: answered',
    path: ['option'],
  });
export type AsksSettledTrigger = z.infer<typeof asksSettledTriggerSchema>;

/**
 * `on.limitUsedUp` of a trigger file: the binding starts when a start of a rule under `limit`
 * is refused because the limit is used up (`left === 0`), on the same item.
 */
export const limitUsedUpTriggerSchema = z
  .object({
    limit: startLimitSchema.shape.name,
    inputs: z.record(z.string().min(1), runEndedInputSourceSchema).optional(),
    checkout: z.literal('ended-run').optional(),
  })
  .strict()
  .refine(entryReadsNeedLinkedItems.check, entryReadsNeedLinkedItems.message);
export type LimitUsedUpTrigger = z.infer<typeof limitUsedUpTriggerSchema>;

/** The kinds of `on` rule, each under the key a file spells it with: the one list of them. */
const onSchema = z
  .object({
    runEnded: runEndedTriggerSchema.optional(),
    runFailed: runFailedTriggerSchema.optional(),
    asksSettled: asksSettledTriggerSchema.optional(),
    limitUsedUp: limitUsedUpTriggerSchema.optional(),
  })
  .strict();
export const ON_KINDS = onSchema.keyof().options;
export type OnKind = (typeof ON_KINDS)[number];
/** What a rule of each kind holds. */
export type OnTriggers = Required<z.infer<typeof onSchema>>;

const triggerConfigShape = {
  version: z.literal(1),
  sourceInstanceId: z.string().min(1),
  binding: resourceStartBindingIntentSchema.omit({
    ...eventDerivedIntentMask,
    itemKey: true,
    wake: true,
    // A binding file cannot choose the config and models of its starts.
    startOverrides: true,
  }),
  item: itemMappingSchema.optional(),
  order: orderEntrySchema.optional(),
  schedule: z
    .object({ intervalSeconds: z.number().int().positive(), runAtLoad: z.boolean() })
    .strict()
    .optional(),
  ...watchedTriggerShape,
  on: onSchema
    .refine(on => ON_KINDS.filter(kind => on[kind] !== undefined).length === 1, {
      message: 'on has exactly one of runEnded, runFailed, asksSettled or limitUsedUp',
    })
    .optional(),
  pack: triggerProvenanceSchema.optional(),
};

/**
 * The top-level keys of a trigger file this binary does not read. A reader that refused one
 * would fail every item run once a newer writer added a key, so readers drop them and
 * `archon trigger check` reports each, keeping a typo such as `schedul` visible.
 */
export function unknownTriggerKeys(value: unknown): string[] {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return [];
  return Object.keys(value).filter(key => !Object.hasOwn(triggerConfigShape, key));
}

/**
 * A trigger file: the binding, and what starts it. `schedule` fires it on an interval, `clock` at
 * times of day (with `settings` merged in), `attention` when something new needs someone, `on` when
 * a run ends, fails or has its asks settled: at most one. With none only `trigger fire` starts it.
 * One that is present must be complete, so a half-written one is never fire-only. Unknown top-level
 * keys are dropped (`unknownTriggerKeys`); inside a known one a key may change a start, so it is strict.
 *
 * `item` names a fire-only binding's item from a field of the fire's `--inputs`, beside `binding`
 * because the launch intent is what the store persists. No other form has an event to map.
 *
 * `order` says an operator orders an item through the binding (`order-entry`). It needs `item`.
 */
export const triggerConfigSchema = z
  .object(triggerConfigShape)
  .refine(config => config.schedule === undefined || config.on === undefined, {
    message: 'A trigger has either a schedule or on, not both',
    path: ['on'],
  })
  .refine(config => config.item === undefined || config.schedule === undefined, {
    message: 'A timer binding maps no item: a tick is about no item',
    path: ['item'],
  })
  .refine(config => config.item === undefined || config.on === undefined, {
    message: 'An on binding maps no item: its start is on the item of the run its event names',
    path: ['item'],
  })
  .superRefine(refineOrder)
  .superRefine(refineWatched)
  .refine(config => config.binding.grants === undefined || config.on?.asksSettled !== undefined, {
    message: 'Only an asks-settled binding grants: an answer is how an operator allows one more',
    path: ['binding', 'grants'],
  })
  // The engine picks the lane of a start on another run's checkout; a fixed one here
  // would contradict it.
  .superRefine((config, context) => {
    const taking = ON_KINDS.find(kind => config.on?.[kind]?.checkout !== undefined);
    if (taking !== undefined && config.binding.launch.isolation.kind !== 'default')
      context.addIssue({
        code: 'custom',
        message: `With on.${taking}.checkout, binding.launch.isolation must be { "kind": "default" }`,
        path: ['binding', 'launch', 'isolation'],
      });
  })
  .transform(withChosenClock);
export type TriggerConfig = z.infer<typeof triggerConfigSchema>;
