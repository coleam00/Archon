/**
 * The hold operations: set a hold on the install, a project or an item, allow a project or
 * item through every broader hold that keeps it, withdraw either or the engine's hold on an
 * ended run (`setRunHold`), and list them. Each is the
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
  type SetTarget,
} from '@archon/workflows/schemas/hold';
import type { RegisteredProject } from '@archon/workflows/schemas/registered-project';
import { itemKeySchema } from '@archon/workflows/schemas/workflow-run';
import { HoldRefusedError, type IWorkflowStore } from '@archon/workflows/store';
import { z } from 'zod';
import type { IWorkflowHostStore } from '../workflows/host-store';
import {
  inputInvalidRefusalSchema,
  operationOver,
  refusalSet,
  type RefusedOutcome,
} from './operation';
import { operatorDeclarations } from './operator-declarations';
import {
  queuedStartDrainFailureSchema,
  queuedStartRefusedSchema,
  undrainedHosts,
  type QueuedStartDrainDeps,
} from './queued-start-drain';
import { notPermittedRefusalSchema, recordedActorName } from './run-authorization';
import {
  projectAmbiguousRefusalSchema,
  projectTargetRefusalKinds,
  resolveTargetProject,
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
    codebases: Pick<IWorkflowHostStore['codebases'], 'listCodebaseClaims'>;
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
  /** A withdrawal of a scope that has no hold and no allow, or whose hold is not the set named. */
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
  message: 'item names an item in one project: name project too',
  path: ['item'],
};
const PROJECT_OR_INSTALL = {
  message: 'Name project (and item), or install for the whole install, not both',
};

/** An item is named in its project; a target with an item and no project is refused. */
const itemHasProject = (input: HoldScopeInput): boolean =>
  input.item === undefined || input.project !== undefined;
/** A set or withdrawal names exactly one of a project and the whole install. */
const projectOrInstall = (input: HoldScopeInput): boolean =>
  (input.project === undefined) !== (input.install === undefined);
/** The whole install, named: a set or withdrawal gives it instead of project. */
const installField = z
  .literal(true)
  .optional()
  .describe('The whole install, every new run on it, instead of project');

/** A target that only resolves by its project: a refusal, or the target. */
type Resolved<T> =
  | { ok: true; target: T; project: RegisteredProject | null }
  | RefusedOutcome<Extract<HoldRefusal, { code: 'unknown_project' | 'project_ambiguous' }>>;

/**
 * The project and item an operator named, as the target the store writes. `project` resolves
 * exactly as an item operation's does (`resolveTargetProject`): a registered project's id, its
 * name, or its project key, which is what a hold stores. A name or key two projects share is refused as
 * ambiguous, and a key no codebase is registered as is refused. An item key the store does
 * not know yet is not refused: a set or allow creates it, so an item can be held before its
 * work arrives.
 */
async function projectTarget(
  deps: HoldDeps,
  project: string,
  item: string | undefined
): Promise<Resolved<AllowTarget>> {
  const resolved = await resolveTargetProject(deps.holds.codebases, project);
  if (!resolved.ok) return refuse(resolved.refusal);
  const { key: projectKey, codebaseId: id, name } = resolved.project;
  return {
    ok: true,
    project: { id, name },
    target:
      item === undefined
        ? { scope: 'project', projectKey }
        : { scope: 'item', projectKey, key: item },
  };
}

/** A set's or withdrawal's scope as the operator stated it: a project (and item), or the install. */
type HoldScopeInput = { project?: string; item?: string; install?: true };

/** The whole install only when `install` says so; nothing is install-wide by a missing project. */
async function holdTarget(deps: HoldDeps, input: HoldScopeInput): Promise<Resolved<SetTarget>> {
  if (input.install === true) return { ok: true, target: { scope: 'install' }, project: null };
  // The input schema refuses neither; this keeps the type honest.
  if (input.project === undefined) throw new Error('A hold names project or install');
  return projectTarget(deps, input.project, input.item);
}

/** A withdrawal's scope: the engine's hold on an ended run, or a set's scope. */
async function withdrawTarget(
  deps: HoldDeps,
  input: HoldScopeInput & { run?: string }
): Promise<Resolved<HoldTarget>> {
  if (input.run !== undefined)
    return { ok: true, target: { scope: 'run', runId: input.run }, project: null };
  return holdTarget(deps, input);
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
 * them at the write, then the hosts the drain after it drained, the starts it refused, which only
 * starting them again answers, the drains that failed, which a later drain can clear, and
 * `undrainedHosts`: the `waitingHosts` that drain did not cover, which wait for their own
 * host's drain.
 */
const opened = {
  stillHeld: z.array(heldStartSchema),
  waitingHosts: z.array(z.string()),
  drainedHosts: z.array(z.string()),
  refusedStarts: z.array(queuedStartRefusedSchema),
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
    refusedStarts: drained.refusedStarts,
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
    install: installField,
    reason: z.string().optional(),
  })
  .refine(projectOrInstall, PROJECT_OR_INSTALL)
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
        setBy: recordedActorName(actor, via),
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
      error: 'nothing is broader than the install, so an allow names project, or project and item',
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
        setBy: recordedActorName(actor, via),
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
  .strictObject({
    project: projectField.optional(),
    item: holdItemField,
    install: installField,
    run: z
      .string()
      .min(1)
      .optional()
      .describe(
        'The ended run whose hold to withdraw, once what its commands left running has stopped'
      ),
    setId: z
      .string()
      .min(1)
      .optional()
      .describe("Withdraw only the scope's hold, and only while its setId is this one"),
  })
  .refine(
    input =>
      input.run === undefined
        ? projectOrInstall(input)
        : input.project === undefined && input.install === undefined && input.item === undefined,
    { message: 'Name project (and item), install for the whole install, or run, and only one' }
  )
  .refine(itemHasProject, ITEM_NEEDS_PROJECT);

/**
 * What a withdrawal removed: the scope's hold with the allows that excepted it (`hold`), or the
 * scope's allows (`allow`), and what that left. `setByOther` says the hold was set under another
 * recorded name than the caller's, so whoever set it can be told.
 */
export const withdrawHoldResultSchema = z.discriminatedUnion('withdrawn', [
  z.object({
    withdrawn: z.literal('hold'),
    hold: holdSchema,
    setByOther: z.boolean(),
    allows: z.array(holdAllowSchema),
    ...opened,
  }),
  z.object({ withdrawn: z.literal('allow'), allows: z.array(holdAllowSchema), ...opened }),
]);

/**
 * Withdraw the scope's hold, with the allows that excepted it, or the scope's allows. With
 * `setId`, only the scope's hold, and only while it is that set: the store compares and
 * withdraws in one step, so a hold set again by someone else in between is kept.
 */
const holdWithdraw = operation(operatorDeclarations.holdWithdraw, {
  input: withdrawHoldInputSchema,
  result: withdrawHoldResultSchema,
  refusals: {
    set: holdRefusals,
    codes: ['unknown_project', 'project_ambiguous', 'nothing_to_withdraw'],
  },
  run: async (deps, input, actor, via) => {
    const resolved = await withdrawTarget(deps, input);
    if (!resolved.ok) return resolved;
    const before = await deps.holds.store.listHeldStarts();
    const withdrawn = await deps.holds.store.withdrawHold(
      resolved.target,
      input.setId === undefined ? undefined : { setId: input.setId }
    );
    if (withdrawn.withdrawn === null)
      return refuse({
        code: 'nothing_to_withdraw',
        message:
          input.setId === undefined
            ? `Nothing is held or allowed on ${describeHoldTarget(resolved.target, resolved.project)}.`
            : `No hold on ${describeHoldTarget(resolved.target, resolved.project)} is the set ${input.setId}; nothing was withdrawn.`,
      });
    const after = await startOpened(deps, before);
    return {
      ok: true,
      result:
        withdrawn.withdrawn === 'hold'
          ? {
              ...withdrawn,
              setByOther: withdrawn.hold.setBy !== recordedActorName(actor, via),
              ...after,
            }
          : { ...withdrawn, ...after },
    };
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
