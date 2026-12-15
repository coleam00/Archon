/**
 * The hold operations: set a hold on the install, a project or an item, allow a project or
 * item through every broader hold that keeps it, withdraw either, and list them. Each is the
 * implementation of its declaration in `./operator-declarations`; the operator table
 * (`./operator-operations`) holds them, and every surface reaches them through it.
 *
 * This module is the one place that turns an operator's `project` and `item` into a hold
 * target; who may write a hold is declared (`admin`) and checked by the operator table. What
 * a hold keeps stays the store's (`keepingHolds`). A withdrawal or allow then drains the queued starts this process drains
 * (`drainQueuedStarts`, which each surface supplies, as for a capacity change), so what the
 * write opened starts at once; a failed drain is reported and never fails the write.
 */
import {
  heldStartSchema,
  holdAllowSchema,
  holdSchema,
  holdsSchema,
  describeHoldTarget,
  type AllowTarget,
  type HeldStart,
  type HoldTarget,
} from '@archon/workflows/schemas/hold';
import type { RecordSurface } from '@archon/workflows/schemas/record-surface';
import { itemKeySchema } from '@archon/workflows/schemas/workflow-run';
import { HoldRefusedError, type IWorkflowStore } from '@archon/workflows/store';
import { z } from 'zod';
import { resolveProjectReference } from '../services/project-reference';
import type { IWorkflowHostStore } from '../workflows/host-store';
import { projectRefForCodebase } from './attention-queue';
import {
  inputInvalidRefusalSchema,
  operationOver,
  refusalSet,
  type RefusedOutcome,
} from './operation';
import { operatorDeclarations } from './operator-declarations';
import {
  queuedStartDrainFailureSchema,
  undrainedHosts,
  type QueuedStartDrainDeps,
} from './queued-start-drain';
import { notPermittedRefusalSchema, requireStartActor, type RunActor } from './run-authorization';
import {
  projectAmbiguousRefusal,
  projectAmbiguousRefusalSchema,
  projectTargetRefusalKinds,
  unknownProjectRefusalSchema,
} from './run-target';

/**
 * What the hold operations read and write: the store's holds, the registered projects a
 * target names, and the drain a withdrawal or allow runs once it is written.
 */
export type HoldDeps = QueuedStartDrainDeps & {
  holds: {
    store: Pick<
      IWorkflowStore,
      'setHold' | 'allowHold' | 'withdrawHold' | 'listHolds' | 'listHeldStarts'
    >;
    codebases: Pick<IWorkflowHostStore['codebases'], 'listCodebases'>;
  };
};

const message = z.string();

export const holdRefusalSchema = z.discriminatedUnion('code', [
  /** No registered project has the id, name or project key `project` names. */
  unknownProjectRefusalSchema,
  projectAmbiguousRefusalSchema,
  /** Only the operator or an admin may set, allow or withdraw a hold. */
  notPermittedRefusalSchema,
  /** A hold on a scope an allow opens: withdraw the allow first. */
  z.object({ code: z.literal('allowed'), message }),
  /** An allow on a scope that is held itself: withdraw its hold instead. */
  z.object({ code: z.literal('held'), message }),
  /** An allow on a scope no broader hold keeps. */
  z.object({ code: z.literal('not_held'), message }),
  /** A withdrawal of a scope that has no hold and no allow. */
  z.object({ code: z.literal('nothing_to_withdraw'), message }),
  inputInvalidRefusalSchema,
]);
export type HoldRefusal = z.infer<typeof holdRefusalSchema>;

export const holdRefusals = refusalSet({
  name: 'HoldRefusal',
  schema: holdRefusalSchema,
  kinds: {
    ...projectTargetRefusalKinds,
    not_permitted: 'forbidden',
    allowed: 'conflict',
    held: 'conflict',
    not_held: 'conflict',
    nothing_to_withdraw: 'conflict',
    input_invalid: 'invalid',
  },
  described: {
    unknown: 'No registered project matches the project named',
    forbidden: 'Only the operator or an admin may set, allow or withdraw a hold',
    conflict:
      'The holds refuse the request: the scope is allowed, held itself, kept by no broader hold, or has nothing to withdraw',
    invalid: 'The request does not fit: the input does not match, or the project name is ambiguous',
  },
});

const operation = operationOver<HoldDeps>();
const { refuse } = holdRefusals;

const projectField = z.string().min(1);
const ITEM_NEEDS_PROJECT = {
  message: 'item (--item) names an item in one project: name project (--project) too',
  path: ['item'],
};

/** An item is named in its project; a target with an item and no project is refused. */
const itemHasProject = (input: { project?: string; item?: string }): boolean =>
  input.item === undefined || input.project !== undefined;

/** A target that only resolves by its project: a refusal, or the target. */
type Resolved<T> =
  | { ok: true; target: T }
  | RefusedOutcome<Extract<HoldRefusal, { code: 'unknown_project' | 'project_ambiguous' }>>;

/**
 * The project and item an operator named, as the target the store writes. `project` is a
 * registered project's id, its name, or its project key, which is how a hold names its
 * project (`project <key>`) and how the commands a hold prints spell it. An item key the
 * store does not know yet is not refused: a set or allow creates it, so an item can be held
 * before its work arrives.
 */
async function projectTarget(
  deps: HoldDeps,
  project: string,
  item: string | undefined
): Promise<Resolved<AllowTarget>> {
  const codebases = await deps.holds.codebases.listCodebases();
  const reference = resolveProjectReference(codebases, project);
  if (reference.kind === 'ambiguous')
    return refuse(projectAmbiguousRefusal(project, reference.candidates));
  const projectKey =
    reference.kind === 'found'
      ? projectRefForCodebase(reference.project).key
      : codebases.some(codebase => projectRefForCodebase(codebase).key === project)
        ? project
        : undefined;
  if (projectKey === undefined)
    return refuse({
      code: 'unknown_project',
      message: `No registered project matches '${project}'. Pass a codebase id, a codebase name, or a project key.`,
    });
  return {
    ok: true,
    target:
      item === undefined
        ? { scope: 'project', projectKey }
        : { scope: 'item', projectKey, key: item },
  };
}

async function holdTarget(
  deps: HoldDeps,
  input: { project?: string; item?: string }
): Promise<Resolved<HoldTarget>> {
  return input.project === undefined
    ? { ok: true, target: { scope: 'install' } }
    : projectTarget(deps, input.project, input.item);
}

/**
 * The name a hold or allow records as who set it: the operator by the name it declared
 * (`--as`), else by its surface; a user by id. The table let only the operator or an admin
 * through, so the actor is known.
 */
function holder(actor: RunActor, via: RecordSurface): string {
  const known = requireStartActor(actor);
  if (known.kind === 'user') return known.userId;
  return known.kind === 'operator' ? (known.declared ?? via) : via;
}

/** A waiting start's key, to find it again after a write. */
function startKey(start: HeldStart): string {
  return start.kind === 'trigger' ? `${start.receiptId}/${start.bindingId}` : start.requestId;
}

/**
 * What a write that removed holds from waiting starts left, from the waiting starts read
 * `before` and `after` it. `stillHeld`: each start the write took a keeping hold from that
 * another hold still keeps. `waitingHosts`: each host with a start no hold keeps, which that
 * host's next drain admits.
 */
export function openedBy(
  before: readonly HeldStart[],
  after: readonly HeldStart[]
): { stillHeld: HeldStart[]; waitingHosts: string[] } {
  const keptBefore = new Map(
    before.map(start => [startKey(start), new Set(start.holds.map(hold => hold.id))])
  );
  const stillHeld = after.filter(start => {
    const was = keptBefore.get(startKey(start));
    return (
      was !== undefined &&
      start.holds.length > 0 &&
      start.holds.length < was.size &&
      start.holds.every(hold => was.has(hold.id))
    );
  });
  const waitingHosts = [
    ...new Set(
      after.flatMap(start =>
        start.holds.length === 0 && start.hostId !== null ? [start.hostId] : []
      )
    ),
  ];
  return { stillHeld, waitingHosts };
}

/**
 * What a withdrawal or allow left and started: `stillHeld` and `waitingHosts` as `openedBy` reads
 * them at the write, then the hosts the drain after it drained, the drains that failed, and
 * `undrainedHosts`: the `waitingHosts` that drain did not cover, which wait for their own
 * host's drain.
 */
const opened = {
  stillHeld: z.array(heldStartSchema),
  waitingHosts: z.array(z.string()),
  drainedHosts: z.array(z.string()),
  failures: z.array(queuedStartDrainFailureSchema),
  undrainedHosts: z.array(z.string()),
};

/** Read what the write opened against `before`, then drain what it let start. */
async function startOpened(deps: HoldDeps, before: readonly HeldStart[]) {
  const left = openedBy(before, await deps.holds.store.listHeldStarts());
  const drained = await deps.drainQueuedStarts();
  return {
    ...left,
    drainedHosts: drained.hostIds,
    failures: drained.failures,
    undrainedHosts: undrainedHosts(left.waitingHosts, drained),
  };
}

/** A hold's item: with `project`, the item in it, and the items part_of it. */
const holdItemField = itemKeySchema
  .optional()
  .describe('With project: the item in it, and the items part_of it');

export const setHoldInputSchema = z
  .strictObject({
    project: projectField.optional(),
    item: holdItemField,
    reason: z.string().optional(),
  })
  .refine(itemHasProject, ITEM_NEEDS_PROJECT);
export const setHoldResultSchema = z.object({ hold: holdSchema, alreadySet: z.boolean() });

/** Hold new runs on the scope; a hold already set is kept as it was (`alreadySet`). */
const holdSet = operation(operatorDeclarations.holdSet, {
  input: setHoldInputSchema,
  result: setHoldResultSchema,
  refusals: {
    set: holdRefusals,
    codes: ['unknown_project', 'project_ambiguous', 'allowed'],
  },
  run: async (deps, input, actor, via) => {
    const resolved = await holdTarget(deps, input);
    if (!resolved.ok) return resolved;
    try {
      const { hold, alreadySet } = await deps.holds.store.setHold({
        target: resolved.target,
        setBy: holder(actor, via),
        reason: input.reason ?? null,
      });
      return { ok: true, result: { hold, alreadySet } };
    } catch (error) {
      if (error instanceof HoldRefusedError && error.code === 'allowed')
        return refuse({ code: 'allowed', message: error.message });
      throw error;
    }
  },
});

export const allowHoldInputSchema = z.strictObject({
  project: z
    .string({
      error:
        'nothing is broader than the install, so an allow names project (--project), or project and item (--item)',
    })
    .min(1),
  item: holdItemField,
  reason: z.string().optional(),
});
export const allowHoldResultSchema = z.object({
  allows: z.array(holdAllowSchema),
  alreadySet: z.boolean(),
  ...opened,
});

/**
 * Allow the scope through every broader hold that keeps it, one allow per hold. Nothing
 * changes (`alreadySet`) when it already was.
 */
const holdAllow = operation(operatorDeclarations.holdAllow, {
  input: allowHoldInputSchema,
  result: allowHoldResultSchema,
  refusals: {
    set: holdRefusals,
    codes: ['unknown_project', 'project_ambiguous', 'held', 'not_held'],
  },
  run: async (deps, input, actor, via) => {
    const resolved = await projectTarget(deps, input.project, input.item);
    if (!resolved.ok) return resolved;
    // Two reads around the write, not a lock: they say what the write opened.
    const before = await deps.holds.store.listHeldStarts();
    try {
      const { allows, alreadySet } = await deps.holds.store.allowHold({
        target: resolved.target,
        setBy: holder(actor, via),
        reason: input.reason ?? null,
      });
      return { ok: true, result: { allows, alreadySet, ...(await startOpened(deps, before)) } };
    } catch (error) {
      if (error instanceof HoldRefusedError && error.code !== 'allowed')
        return refuse({ code: error.code, message: error.message });
      throw error;
    }
  },
});

export const withdrawHoldInputSchema = z
  .strictObject({ project: projectField.optional(), item: holdItemField })
  .refine(itemHasProject, ITEM_NEEDS_PROJECT);

/**
 * What a withdrawal removed: the scope's hold with the allows that excepted it (`hold`), or the
 * scope's allows (`allow`), and what that left.
 */
export const withdrawHoldResultSchema = z.discriminatedUnion('withdrawn', [
  z.object({
    withdrawn: z.literal('hold'),
    hold: holdSchema,
    allows: z.array(holdAllowSchema),
    ...opened,
  }),
  z.object({ withdrawn: z.literal('allow'), allows: z.array(holdAllowSchema), ...opened }),
]);

/** Withdraw the scope's hold, with the allows that excepted it, or the scope's allows. */
const holdWithdraw = operation(operatorDeclarations.holdWithdraw, {
  input: withdrawHoldInputSchema,
  result: withdrawHoldResultSchema,
  refusals: {
    set: holdRefusals,
    codes: ['unknown_project', 'project_ambiguous', 'nothing_to_withdraw'],
  },
  run: async (deps, input) => {
    const resolved = await holdTarget(deps, input);
    if (!resolved.ok) return resolved;
    const before = await deps.holds.store.listHeldStarts();
    const withdrawn = await deps.holds.store.withdrawHold(resolved.target);
    if (withdrawn.withdrawn === null)
      return refuse({
        code: 'nothing_to_withdraw',
        message: `Nothing is held or allowed on ${describeHoldTarget(resolved.target)}.`,
      });
    return { ok: true, result: { ...withdrawn, ...(await startOpened(deps, before)) } };
  },
});

/** Every hold and every allow; anyone may read them. */
const holdList = operation(operatorDeclarations.holdList, {
  input: z.strictObject({}),
  result: holdsSchema,
  refusals: { set: holdRefusals, codes: [] },
  run: async deps => ({ ok: true, result: await deps.holds.store.listHolds() }),
});

/** The hold operations; each is an entry on the operator table. */
export const holdOperationEntries = {
  holdSet,
  holdAllow,
  holdWithdraw,
  holdList,
} as const;
