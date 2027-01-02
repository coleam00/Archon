/**
 * The capacity operations: list how many runs each resource admits at once, with its live holders,
 * the paused runs waiting for it, its queued starts and the items in work under its items limit,
 * beside the provider attempts holding capacity; set either number for one resource; and release
 * one provider attempt. Each is the implementation of its declaration in `./operator-declarations`;
 * the operator table holds them.
 *
 * A resource's numbers live in the install config (`concurrency.resources.<resource>` and
 * `concurrency.items.<resource>`) and nowhere else: a set writes it there and then drains, so a
 * start waiting on the resource is admitted as soon as the new number leaves room, instead of at
 * the next run end or wake pass. Lowering one never stops a run; admission only admits less until
 * the holders fall under it.
 */
import {
  admissionCapacity,
  compareCodeUnits,
  type IResourceStartStore,
} from '@archon/workflows/resource-start-store';
import {
  DEFAULT_RESOURCE_CAPACITY,
  declaredCapacitySchema,
  resourceNameSchema,
} from '@archon/workflows/schemas/resource-name';
import {
  resourceSlotInspectionSchema,
  type ResourceSlotInspection,
} from '@archon/workflows/schemas/resource-slot';
import { ITEMS_LIMIT_FEATURE } from '@archon/workflows/schemas/items-limit';
import { FileStoreUnsupportedError } from '@archon/workflows/file-store';
import { ConcurrencyConfigError } from '@archon/workflows/store';
import { z } from 'zod';
import { loadAdmissionConfig } from '../config/concurrency-config';
import { updateGlobalConfig } from '../config/config-loader';
import { ConfigParseError, InvalidConfigError } from '../config/config-validation';
import { loadStoreSelection } from '../config/store-selection';
import { listProviderAttemptHolders, releaseProviderAttemptHolder } from '../db/provider-attempts';
import { inputInvalidRefusalSchema, operationOver, refusalSet } from './operation';
import { operatorDeclarations } from './operator-declarations';
import {
  queuedStartDrainFailureSchema,
  queuedStartRefusedSchema,
  queuedStartRetryingSchema,
  undrainedHosts,
  type QueuedStartDrainDeps,
} from './queued-start-drain';
import { notPermittedRefusalSchema, notPermittedRefusals } from './run-authorization';

/**
 * What the capacity operations read: the store's slot read, beside the drain of queued
 * starts a set runs once the number is written.
 */
export type CapacityDeps = QueuedStartDrainDeps & {
  capacity: { store: Pick<IResourceStartStore, 'listResourceSlots'> };
};

export const capacityRefusalSchema = z.discriminatedUnion('code', [
  notPermittedRefusalSchema,
  z.object({ code: z.literal('config_refused'), message: z.string() }),
  inputInvalidRefusalSchema,
]);
export type CapacityRefusal = z.infer<typeof capacityRefusalSchema>;

export const capacityRefusals = refusalSet({
  name: 'CapacityRefusal',
  schema: capacityRefusalSchema,
  byCode: {
    ...notPermittedRefusals,
    config_refused: {
      kind: 'conflict',
      meaning:
        'The install config cannot be used, or changed as asked. Nothing was written; the message says what is wrong.',
    },
  },
});
const { refuse } = capacityRefusals;

/** A config the operation cannot read or write, as its refusal; anything else throws. */
function configRefused(error: unknown) {
  if (error instanceof ConcurrencyConfigError)
    return refuse({ code: 'config_refused', message: error.message });
  if (error instanceof ConfigParseError || error instanceof InvalidConfigError)
    return refuse({ code: 'config_refused', message: error.summary });
  throw error;
}

/**
 * Every resource admission knows, or the one `resource` names: each slot as the store reads
 * it, and each install config number no start has used yet, which admission would apply.
 */
async function listCapacity(
  deps: CapacityDeps,
  resource: string | undefined
): Promise<ResourceSlotInspection[]> {
  const slots = [
    ...(await deps.capacity.store.listResourceSlots(
      resource === undefined ? {} : { resources: [resource] }
    )),
  ];
  const listed = new Set(slots.map(slot => slot.resource));
  const config = await loadAdmissionConfig();
  const capacities = config.resourceCapacities();
  const itemLimits = config.itemLimits();
  for (const name of new Set([...capacities.keys(), ...itemLimits.keys()])) {
    if (listed.has(name) || (resource !== undefined && name !== resource)) continue;
    const items = itemLimits.get(name);
    slots.push({
      resource: name,
      ...admissionCapacity(capacities.get(name), DEFAULT_RESOURCE_CAPACITY),
      holders: [],
      waiters: [],
      queued: [],
      items: items === undefined ? null : { limit: items, inWork: [] },
    });
  }
  return slots.sort((a, b) => compareCodeUnits(a.resource, b.resource));
}

const providerAttemptFields = {
  provider: z.string(),
  attemptId: z.string(),
  acquiredAt: z.string(),
};
/** A provider attempt holding capacity. One whose owner record is corrupt says so instead. */
const providerAttemptSchema = z.union([
  z.object({
    ...providerAttemptFields,
    owner: z.object({ host: z.string(), pid: z.number().int() }),
    /** Whether the owner is on the host that answers. */
    ownerOnThisHost: z.boolean(),
  }),
  z.object({ ...providerAttemptFields, owner: z.null(), invalidOwner: z.string() }),
]);
type ProviderAttempt = z.infer<typeof providerAttemptSchema>;

/** Every provider attempt holding capacity; none when `resource` names a resource. */
async function listProviderAttempts(resource: string | undefined): Promise<ProviderAttempt[]> {
  // The file store refuses provider caps at startup, so there no attempt holds capacity.
  if (resource !== undefined || (await loadStoreSelection()) === 'files') return [];
  return (await listProviderAttemptHolders()).map(holder =>
    holder.owner === null
      ? holder
      : {
          ...holder,
          // Named field by field: `instance` is the liveness check's own token, not published.
          owner: { host: holder.owner.host, pid: holder.owner.pid },
        }
  );
}

const operation = operationOver<CapacityDeps>();

export const listCapacityInputSchema = z.strictObject({ resource: resourceNameSchema.optional() });
export const listCapacityResultSchema = z.object({
  resources: z.array(resourceSlotInspectionSchema),
  attempts: z.array(providerAttemptSchema),
});

/**
 * Each resource's limit and where it comes from, its live holders, the paused runs waiting for it,
 * its queued starts and the items in work under its items limit, and the provider attempts holding
 * capacity, whose ids `capacityRelease` takes.
 */
const capacityList = operation(operatorDeclarations.capacityList, {
  input: listCapacityInputSchema,
  result: listCapacityResultSchema,
  refusals: { set: capacityRefusals, codes: ['config_refused'] },
  run: async (deps, { resource }) => {
    try {
      return {
        ok: true,
        result: {
          resources: await listCapacity(deps, resource),
          attempts: await listProviderAttempts(resource),
        },
      };
    } catch (error) {
      return configRefused(error);
    }
  },
});

const namedResource = { resource: resourceNameSchema };

export const setCapacityInputSchema = z.union(
  [
    /** How many runs it admits at once. */
    z.strictObject({
      ...namedResource,
      limit: declaredCapacitySchema,
      items: declaredCapacitySchema.optional(),
    }),
    /** How many items may be in work on it at the same time. */
    z.strictObject({ ...namedResource, items: declaredCapacitySchema }),
    /** Remove that number, so any number of items may be in work. */
    z.strictObject({
      ...namedResource,
      clearItems: z.literal(true),
      limit: declaredCapacitySchema.optional(),
    }),
  ],
  {
    error:
      'Set how many runs it admits with limit, how many items may be in work with items, or remove that number with clearItems: true. items and clearItems do not go together. Each number is a positive whole number.',
  }
);

/**
 * A set's result: `limit`, the number of runs now in the install config, and `previous`, the one it
 * replaced (null when none was set), both null when the call set no number of runs; `items`, the
 * same of the items limit, null when the call did not touch it, its `limit` null once removed; the
 * hosts the set drained, the starts that drain refused, those it put back to be prepared again, the
 * drains that failed, and the slot read after the drain. A failed host is in `failures`, never in
 * `drainedHosts`. A start still in `slot.queued` waits for room, for a retry of its host's failed
 * drain, or, when its host is in neither list, for that host's own drain: `undrainedHosts` lists
 * those hosts. `slot` is null for a resource no start has used yet, and `undrainedHosts` is then
 * empty.
 */
export const setCapacityResultSchema = z.object({
  resource: z.string(),
  limit: z.number().int().nullable(),
  previous: z.number().int().nullable(),
  items: z
    .object({ limit: z.number().int().nullable(), previous: z.number().int().nullable() })
    .nullable(),
  drainedHosts: z.array(z.string()),
  refusedStarts: z.array(queuedStartRefusedSchema),
  retryingStarts: z.array(queuedStartRetryingSchema),
  failures: z.array(queuedStartDrainFailureSchema),
  slot: resourceSlotInspectionSchema.nullable(),
  undrainedHosts: z.array(z.string()),
});

/** Set how many runs a resource admits at once, or how many items may be in work there, then drain. */
const capacitySet = operation(operatorDeclarations.capacitySet, {
  input: setCapacityInputSchema,
  result: setCapacityResultSchema,
  refusals: { set: capacityRefusals, codes: ['config_refused'] },
  run: async (deps, input) => {
    const { resource } = input;
    const limit = 'limit' in input ? input.limit : undefined;
    const itemsLimit = 'clearItems' in input ? null : input.items;
    // Refused before the write: the file store does not start with the key in its config.
    if (itemsLimit !== undefined && (await loadStoreSelection()) === 'files')
      throw new FileStoreUnsupportedError(ITEMS_LIMIT_FEATURE);
    let before: { limit: number | null; items: number | null };
    try {
      const config = await loadAdmissionConfig();
      before = {
        limit: config.resourceCapacities().get(resource) ?? null,
        items: config.itemLimits().get(resource) ?? null,
      };
      await updateGlobalConfig({
        concurrency: {
          ...(limit === undefined ? {} : { resources: { [resource]: limit } }),
          ...(itemsLimit === undefined ? {} : { items: { [resource]: itemsLimit } }),
        },
      });
    } catch (error) {
      return configRefused(error);
    }
    const drained = await deps.drainQueuedStarts();
    const [slot] = await deps.capacity.store.listResourceSlots({ resources: [resource] });
    return {
      ok: true,
      result: {
        resource,
        limit: limit ?? null,
        previous: limit === undefined ? null : before.limit,
        items: itemsLimit === undefined ? null : { limit: itemsLimit, previous: before.items },
        drainedHosts: drained.hostIds,
        refusedStarts: drained.refusedStarts,
        retryingStarts: drained.retryingStarts,
        failures: drained.failures,
        slot: slot ?? null,
        undrainedHosts: undrainedHosts(slot?.queued.map(start => start.hostId) ?? [], drained),
      },
    };
  },
});

export const capacityReleaseRefusalSchema = z.discriminatedUnion('code', [
  /** Only the operator or an admin may release a holder: it admits other users' attempts. */
  notPermittedRefusalSchema,
  z.object({ code: z.literal('unknown_attempt'), message: z.string() }),
  z.object({ code: z.literal('owner_running'), message: z.string() }),
  inputInvalidRefusalSchema,
]);
export type CapacityReleaseRefusal = z.infer<typeof capacityReleaseRefusalSchema>;

export const capacityReleaseRefusals = refusalSet({
  name: 'CapacityReleaseRefusal',
  schema: capacityReleaseRefusalSchema,
  byCode: {
    ...notPermittedRefusals,
    unknown_attempt: {
      kind: 'unknown',
      meaning: 'No provider attempt with this id holds capacity.',
    },
    owner_running: {
      kind: 'conflict',
      meaning:
        "The attempt's process on this host may still be running, so its capacity was not released.",
    },
  },
});

/**
 * Free one provider attempt's capacity for a holder this host cannot prove gone, such as a
 * process on another host. What it frees and refuses is `releaseProviderAttemptHolder`'s.
 * Attempt holders live only in the SQL store.
 */
const capacityRelease = operation(operatorDeclarations.capacityRelease, {
  input: z.strictObject({ attempt: z.string().min(1) }),
  result: z.object({ attempt: z.string() }),
  refusals: { set: capacityReleaseRefusals, codes: ['unknown_attempt', 'owner_running'] },
  run: async (_deps, { attempt }) => {
    if ((await loadStoreSelection()) === 'files')
      throw new FileStoreUnsupportedError('Provider attempt release');
    const { refuse } = capacityReleaseRefusals;
    switch (await releaseProviderAttemptHolder(attempt)) {
      case 'released':
        return { ok: true, result: { attempt } };
      case 'not_found':
        return refuse({
          code: 'unknown_attempt',
          message: `No provider attempt ${attempt} holds capacity.`,
        });
      case 'owner_running':
        return refuse({
          code: 'owner_running',
          message: `Provider attempt ${attempt} belongs to a process still running on this host; it was not released.`,
        });
    }
  },
});

/** The capacity operations; each is an entry on the operator table. */
export const capacityOperationEntries = { capacityList, capacitySet, capacityRelease } as const;
