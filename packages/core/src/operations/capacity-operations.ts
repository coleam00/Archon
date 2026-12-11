/**
 * The capacity operations: list how many runs each resource admits at once, with its live
 * holders and queued starts, and set that number for one resource. Each is the implementation
 * of its declaration in `./operator-declarations`; the operator table holds them.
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
import { ConcurrencyConfigError } from '@archon/workflows/store';
import { z } from 'zod';
import { loadResourceCapacities } from '../config/concurrency-config';
import { updateGlobalConfig } from '../config/config-loader';
import { ConfigParseError, InvalidConfigError } from '../config/config-validation';
import type { UserRole } from '../schemas/user';
import { inputInvalidRefusalSchema, operationOver, refusalSet } from './operation';
import { operatorDeclarations } from './operator-declarations';
import { authorizeRunAction } from './run-authorization';

/** A drain failure: the host whose drain failed, or none when a trigger file did not read. */
const drainFailureSchema = z.object({ hostId: z.string().optional(), error: z.string() });

/** What a drain did: the hosts it drained and the drains that failed. */
export interface CapacityDrain {
  hostIds: string[];
  failures: z.infer<typeof drainFailureSchema>[];
}

export interface CapacityDeps {
  capacity: {
    store: Pick<IResourceStartStore, 'listResourceSlots'>;
    /**
     * Drain the hosts this process drains, so starts waiting on a raised resource are admitted
     * now. Each surface drains what it already drains: the CLI every host its install's trigger
     * files name, a server its own host. A start on any other host waits for that host's drain.
     */
    drainStarts(): Promise<CapacityDrain>;
    /** The role of a signed-in caller, for the operator-or-admin rule. */
    roleOf(userId: string): Promise<UserRole | undefined>;
  };
}

export const capacityRefusalSchema = z.discriminatedUnion('code', [
  /** Only the operator or an admin may change how many runs a resource admits. */
  z.object({ code: z.literal('not_permitted'), message: z.string() }),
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
      slots.push({ resource: name, limit, source: 'install_config', holders: [], queued: [] });
  return slots.sort((a, b) => compareCodeUnits(a.resource, b.resource));
}

const operation = operationOver<CapacityDeps>();

export const listCapacityInputSchema = z.strictObject({ resource: resourceNameSchema.optional() });
export const listCapacityResultSchema = z.object({
  resources: z.array(resourceSlotInspectionSchema),
});

/** Each resource's limit and where it comes from, its live holders and its queued starts. */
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
 * none was set), the hosts the set drained and the drains that failed, and the slot read
 * after the drain. A start still in `slot.queued` waits for room, or for its host's own drain
 * when its `hostId` is not among `drainedHosts`. `slot` is null for a resource no start has
 * used yet.
 */
export const setCapacityResultSchema = z.object({
  resource: z.string(),
  limit: z.number().int(),
  previous: z.number().int().nullable(),
  drainedHosts: z.array(z.string()),
  failures: z.array(drainFailureSchema),
  slot: resourceSlotInspectionSchema.nullable(),
});

/** Set how many runs a resource admits at once, in the install config, then drain. */
const capacitySet = operation(operatorDeclarations.capacitySet, {
  input: setCapacityInputSchema,
  result: setCapacityResultSchema,
  refusals: { set: capacityRefusals, codes: ['not_permitted', 'config_refused'] },
  run: async (deps, { resource, limit }, actor) => {
    // An install-wide number reaches every user's runs, so no run's starter may set it: only
    // the operator or an admin, as with a ruling.
    const role = actor.kind === 'user' ? await deps.capacity.roleOf(actor.userId) : undefined;
    if (!authorizeRunAction(actor, null, role))
      return refuse({
        code: 'not_permitted',
        message:
          'Only an admin can change how many runs a resource admits. An operator can grant admin with `archon user role <user-id> admin`.',
      });
    let previous: number | null;
    try {
      previous = (await loadResourceCapacities()).get(resource) ?? null;
      await updateGlobalConfig({ concurrency: { resources: { [resource]: limit } } });
    } catch (error) {
      return configRefused(error);
    }
    const drained = await deps.capacity.drainStarts();
    const [slot] = await deps.capacity.store.listResourceSlots({ resources: [resource] });
    return {
      ok: true,
      result: {
        resource,
        limit,
        previous,
        drainedHosts: drained.hostIds,
        failures: drained.failures,
        slot: slot ?? null,
      },
    };
  },
});

/** The capacity operations; each is an entry on the operator table. */
export const capacityOperationEntries = { capacityList, capacitySet } as const;
