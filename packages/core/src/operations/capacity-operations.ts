/**
 * The capacity operations: list how many runs each resource admits at once, with its live
 * holders, the paused runs waiting for it and its queued starts, and set that number for one
 * resource. Each is the implementation of its declaration in `./operator-declarations`; the
 * operator table holds them.
 *
 * The number lives in the install config (`concurrency.resources.<resource>`) and nowhere
 * else: a set writes it there and then drains, so a start waiting on the resource is admitted
 * as soon as the new number leaves room, instead of at the next run end or wake pass.
 * Lowering it never stops a run; admission only admits less until the holders fall under it.
 */
import { compareCodeUnits, type IResourceStartStore } from '@archon/workflows/resource-start-store';
import {
  declaredCapacitySchema,
  resourceNameSchema,
} from '@archon/workflows/schemas/resource-name';
import {
  resourceSlotInspectionSchema,
  type ResourceSlotInspection,
} from '@archon/workflows/schemas/resource-slot';
import { FileStoreUnsupportedError } from '@archon/workflows/file-store';
import { ConcurrencyConfigError } from '@archon/workflows/store';
import { z } from 'zod';
import { loadResourceCapacities } from '../config/concurrency-config';
import { updateGlobalConfig } from '../config/config-loader';
import { ConfigParseError, InvalidConfigError } from '../config/config-validation';
import { loadStoreSelection } from '../config/store-selection';
import { releaseProviderAttemptHolder } from '../db/provider-attempts';
import { inputInvalidRefusalSchema, operationOver, refusalSet } from './operation';
import { operatorDeclarations } from './operator-declarations';
import {
  queuedStartDrainFailureSchema,
  queuedStartRefusedSchema,
  undrainedHosts,
  type QueuedStartDrainDeps,
} from './queued-start-drain';
import { notPermittedRefusalSchema } from './run-authorization';

/**
 * What the capacity operations read: the store's slot read, beside the drain of queued
 * starts a set runs once the number is written.
 */
export type CapacityDeps = QueuedStartDrainDeps & {
  capacity: { store: Pick<IResourceStartStore, 'listResourceSlots'> };
};

export const capacityRefusalSchema = z.discriminatedUnion('code', [
  /** Only the operator or an admin may change how many runs a resource admits. */
  notPermittedRefusalSchema,
  /** The install config does not read, or cannot take the change. Nothing was written. */
  z.object({ code: z.literal('config_refused'), message: z.string() }),
  inputInvalidRefusalSchema,
]);
export type CapacityRefusal = z.infer<typeof capacityRefusalSchema>;

export const capacityRefusals = refusalSet({
  name: 'CapacityRefusal',
  schema: capacityRefusalSchema,
  kinds: { not_permitted: 'forbidden', config_refused: 'conflict', input_invalid: 'invalid' },
  described: {
    forbidden: 'Only the operator or an admin may change capacity',
    conflict: 'The install config does not read, or cannot take the change; nothing was written',
    invalid: 'The input does not fit: a resource name and a positive whole number',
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
  for (const [name, limit] of await loadResourceCapacities())
    if (!listed.has(name) && (resource === undefined || name === resource))
      slots.push({
        resource: name,
        limit,
        source: 'install_config',
        holders: [],
        waiters: [],
        queued: [],
      });
  return slots.sort((a, b) => compareCodeUnits(a.resource, b.resource));
}

const operation = operationOver<CapacityDeps>();

export const listCapacityInputSchema = z.strictObject({ resource: resourceNameSchema.optional() });
export const listCapacityResultSchema = z.object({
  resources: z.array(resourceSlotInspectionSchema),
});

/**
 * Each resource's limit and where it comes from, its live holders, the paused runs waiting for
 * it and its queued starts.
 */
const capacityList = operation(operatorDeclarations.capacityList, {
  input: listCapacityInputSchema,
  result: listCapacityResultSchema,
  refusals: { set: capacityRefusals, codes: ['config_refused'] },
  run: async (deps, { resource }) => {
    try {
      return { ok: true, result: { resources: await listCapacity(deps, resource) } };
    } catch (error) {
      return configRefused(error);
    }
  },
});

export const setCapacityInputSchema = z.strictObject({
  resource: resourceNameSchema,
  limit: declaredCapacitySchema,
});

/**
 * A set's result: the number now in the install config and the one it replaced (null when
 * none was set), the hosts the set drained, the starts that drain refused, the drains that
 * failed, and the slot read after the drain. A failed host is in `failures`, never in `drainedHosts`. A start still in
 * `slot.queued` waits for room, for a retry of its host's failed drain, or, when its host is in
 * neither list, for that host's own drain: `undrainedHosts` lists those hosts. `slot` is null
 * for a resource no start has used yet, and `undrainedHosts` is then empty.
 */
export const setCapacityResultSchema = z.object({
  resource: z.string(),
  limit: z.number().int(),
  previous: z.number().int().nullable(),
  drainedHosts: z.array(z.string()),
  refusedStarts: z.array(queuedStartRefusedSchema),
  failures: z.array(queuedStartDrainFailureSchema),
  slot: resourceSlotInspectionSchema.nullable(),
  undrainedHosts: z.array(z.string()),
});

/** Set how many runs a resource admits at once, in the install config, then drain. */
const capacitySet = operation(operatorDeclarations.capacitySet, {
  input: setCapacityInputSchema,
  result: setCapacityResultSchema,
  refusals: { set: capacityRefusals, codes: ['config_refused'] },
  run: async (deps, { resource, limit }) => {
    let previous: number | null;
    try {
      previous = (await loadResourceCapacities()).get(resource) ?? null;
      await updateGlobalConfig({ concurrency: { resources: { [resource]: limit } } });
    } catch (error) {
      return configRefused(error);
    }
    const drained = await deps.drainQueuedStarts();
    const [slot] = await deps.capacity.store.listResourceSlots({ resources: [resource] });
    return {
      ok: true,
      result: {
        resource,
        limit,
        previous,
        drainedHosts: drained.hostIds,
        refusedStarts: drained.refusedStarts,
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
  /** No provider attempt by that id holds capacity. */
  z.object({ code: z.literal('unknown_attempt'), message: z.string() }),
  /** The attempt's process is still running on this host. Nothing was released. */
  z.object({ code: z.literal('owner_running'), message: z.string() }),
  inputInvalidRefusalSchema,
]);
export type CapacityReleaseRefusal = z.infer<typeof capacityReleaseRefusalSchema>;

export const capacityReleaseRefusals = refusalSet({
  name: 'CapacityReleaseRefusal',
  schema: capacityReleaseRefusalSchema,
  kinds: {
    not_permitted: 'forbidden',
    unknown_attempt: 'unknown',
    owner_running: 'conflict',
    input_invalid: 'invalid',
  },
  described: {
    forbidden: 'Only the operator or an admin may release a provider attempt',
    unknown: 'No provider attempt by that id holds capacity',
    conflict: 'The attempt belongs to a process still running on this host; it was not released',
    invalid: 'The input does not fit: an attempt id',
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
