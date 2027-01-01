/**
 * The hold operations: set a hold on the install, a project or an item, or a condition on an item
 * that ends by itself (`untilItem`: once that item has landed; `untilPullRequest`: once that pull
 * request has merged), allow a project or item through every broader hold that keeps it, withdraw
 * either or the engine's hold on an ended run (`setRunHold`), and list them. Each is the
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
  describeConditionWithdrawals,
  describeHoldTarget,
  type AllowTarget,
  type HeldStart,
  type HoldTarget,
  type SetTarget,
} from '@archon/workflows/schemas/hold';
import { NOT_A_PULL_REQUEST, type ReadPullRequest } from '@archon/workflows/pull-request-read';
import type { ConditionInput } from '@archon/workflows/resource-start-store';
import { shellWord } from '@archon/paths/shell-word';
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
import {
  notPermittedRefusalSchema,
  notPermittedRefusals,
  recordedActorName,
} from './run-authorization';
import {
  projectAmbiguousRefusalSchema,
  projectTargetRefusals,
  itemTargetRefusals,
  resolveTargetProject,
  unknownItemRefusalSchema,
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
      'setHold' | 'setCondition' | 'allowHold' | 'withdrawHold' | 'listHolds' | 'listHeldStarts'
    >;
    codebases: Pick<IWorkflowHostStore['codebases'], 'listCodebaseClaims'>;
    /** Reads an awaited pull request as the project, before the condition is written. */
    readPullRequest: ReadPullRequest;
  };
};

const message = z.string();

export const holdRefusalSchema = z.discriminatedUnion('code', [
  unknownProjectRefusalSchema,
  projectAmbiguousRefusalSchema,
  notPermittedRefusalSchema,
  z.object({ code: z.literal('allowed'), message }),
  z.object({ code: z.literal('held'), message }),
  z.object({ code: z.literal('not_held'), message }),
  z.object({ code: z.literal('conditional'), message }),
  unknownItemRefusalSchema,
  z.object({ code: z.literal('waits_on_itself'), message }),
  z.object({ code: z.literal('nothing_to_withdraw'), message }),
  inputInvalidRefusalSchema,
]);
export type HoldRefusal = z.infer<typeof holdRefusalSchema>;

export const holdRefusals = refusalSet({
  name: 'HoldRefusal',
  schema: holdRefusalSchema,
  byCode: {
    ...projectTargetRefusals,
    ...itemTargetRefusals,
    ...notPermittedRefusals,
    allowed: {
      kind: 'conflict',
      meaning:
        'The project or item is allowed through a broader hold. Withdraw that allow before setting a hold on it.',
    },
    held: {
      kind: 'conflict',
      meaning:
        'The project or item is held itself, which an allow does not lift. Withdraw its own hold instead.',
    },
    not_held: {
      kind: 'conflict',
      meaning:
        'No broader hold keeps the project or item, so there is nothing to allow it through.',
    },
    conditional: {
      kind: 'conflict',
      meaning:
        'A hold set with untilItem or untilPullRequest keeps the project or item from above, and no allow lets work past one. Withdraw that hold by its setId instead.',
    },
    waits_on_itself: {
      kind: 'conflict',
      meaning:
        'Items would wait on each other, so none could start. The message names each of them. Nothing was set.',
    },
    nothing_to_withdraw: {
      kind: 'conflict',
      meaning:
        'The scope has no hold or allow of its own, or no hold with the setId named. Without setId, a hold set with untilItem or untilPullRequest is left in place, and the message names it. Nothing was withdrawn.',
    },
  },
});

const operation = operationOver<HoldDeps>();
const { refuse } = holdRefusals;

/** The item in the project, and the items part_of it; the install and a run have no item. */
const heldItem = itemKeySchema.describe('With project: the item in it, and the items part_of it');
const holdItemField = heldItem.optional();
const HELD_PROJECT = 'The registered project, by id, name or key';
const projectScope = { project: z.string().min(1).describe(HELD_PROJECT), item: holdItemField };
/** The whole install, named: never the default of a missing project. */
const installScope = {
  install: z.literal(true).describe('The whole install, every new run on it, instead of project'),
};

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

/** A set's or withdrawal's scope: the whole install only when `install` says so, or a project (and item). */
async function holdTarget(
  deps: HoldDeps,
  input: { install: true } | { project: string; item?: string | undefined }
): Promise<Resolved<SetTarget>> {
  if ('install' in input) return { ok: true, target: { scope: 'install' }, project: null };
  return projectTarget(deps, input.project, input.item);
}

/** A withdrawal's scope: the engine's hold on an ended run, or a set's scope. */
async function withdrawTarget(
  deps: HoldDeps,
  input: z.output<typeof withdrawHoldInputSchema>
): Promise<Resolved<HoldTarget>> {
  if ('run' in input)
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

const reasonField = {
  reason: z.string().optional().describe('Why, shown wherever the hold is read'),
};
/** A web URL that carries no login: it is stored, and shown wherever the hold is. */
const pullRequestUrlSchema = z.string().refine(text => {
  if (!URL.canParse(text)) return false;
  const { protocol, username, password } = new URL(text);
  return ['http:', 'https:'].includes(protocol) && username === '' && password === '';
}, 'must be the http(s) URL of a pull request, with no user name or password in it');
export const setHoldInputSchema = z.union(
  [
    z.strictObject({ ...projectScope, ...reasonField }),
    z.strictObject({ ...installScope, ...reasonField }),
    z.strictObject({
      project: projectScope.project,
      item: heldItem,
      untilItem: itemKeySchema.describe(
        'With project and item: hold the item only until this item of the same project has landed, then start what it kept. An item has landed when its merge is recorded, or, for a work order, when every part has. Archon must already know the item: something is recorded on it, such as a title'
      ),
      ...reasonField,
    }),
    z.strictObject({
      project: projectScope.project,
      item: heldItem,
      untilPullRequest: pullRequestUrlSchema.describe(
        'With project and item: hold the item only until the pull request at this URL has merged, whoever merges it, then start what it kept. It need not belong to an item or to the project'
      ),
      ...reasonField,
    }),
  ],
  {
    error:
      'Name one scope: project (and item in it), or install: true for the whole install. untilItem and untilPullRequest each need project and item, and one hold takes one of them.',
  }
);
export const setHoldResultSchema = z.object({ hold: holdSchema, alreadySet: z.boolean() });

type ConditionalSetInput = Extract<
  z.output<typeof setHoldInputSchema>,
  { untilItem: string } | { untilPullRequest: string }
>;

/** What the input waits for; a pull request is read here, before any lock is taken. */
async function awaitedIn(
  deps: HoldDeps,
  input: ConditionalSetInput,
  codebaseId: string
): Promise<{ until: ConditionInput } | { notPullRequest: string }> {
  if ('untilItem' in input) return { until: { kind: 'item_landed', key: input.untilItem } };
  const { untilPullRequest: pullRequest } = input;
  const answer = await deps.holds.readPullRequest(pullRequest, codebaseId);
  // Any other failure is "not yet": the pass asks the forge again.
  if ('failure' in answer && answer.failure.kind === NOT_A_PULL_REQUEST)
    return { notPullRequest: answer.failure.message };
  return { until: { kind: 'pull_request_merged', pullRequest, answer } };
}

/**
 * Hold the item until `untilItem` has landed or `untilPullRequest` has merged. Already so,
 * nothing is held: the hold returned reads `met` and is not stored.
 */
async function setCondition(deps: HoldDeps, input: ConditionalSetInput, setBy: string) {
  const resolved = await resolveTargetProject(deps.holds.codebases, input.project);
  if (!resolved.ok) return refuse(resolved.refusal);
  const { project } = resolved;
  const awaited = await awaitedIn(deps, input, project.codebaseId);
  if ('notPullRequest' in awaited)
    return refuse({
      code: 'input_invalid',
      message: `untilPullRequest: ${awaited.notPullRequest}. Nothing was set.`,
    });
  const { until } = awaited;
  try {
    const result = await deps.holds.store.setCondition({
      target: { scope: 'item', projectKey: project.key, key: input.item },
      until,
      setBy,
      reason: input.reason ?? null,
    });
    return { ok: true as const, result };
  } catch (error) {
    if (
      error instanceof HoldRefusedError &&
      error.code === 'unknown_item' &&
      until.kind === 'item_landed'
    )
      return refuse({
        code: error.code,
        // Not `unknownItemRefusal`: the key can be right, for an item nothing has recorded yet.
        message:
          `Archon does not know an item '${until.key}' in project ${project.name} yet: it knows an item once something is recorded on it. ` +
          'If the key is right, record its title with itemTitleSet ' +
          `(on the CLI: \`archon ${operatorDeclarations.itemTitleSet.cli.command.join(' ')} --project ${shellWord(project.codebaseId)} --item ${shellWord(until.key)} --title <title>\`), then set the hold again. Nothing was set.`,
      });
    if (error instanceof HoldRefusedError && error.code === 'waits_on_itself')
      return refuse({ code: error.code, message: error.message });
    throw error;
  }
}

/**
 * Hold new runs on the scope, with `untilItem` or `untilPullRequest` only until that is so; a hold
 * already set is kept as it was (`alreadySet`).
 */
const holdSet = operation(operatorDeclarations.holdSet, {
  input: setHoldInputSchema,
  result: setHoldResultSchema,
  refusals: {
    set: holdRefusals,
    codes: [
      'unknown_project',
      'project_ambiguous',
      'allowed',
      'unknown_item',
      'waits_on_itself',
      'input_invalid',
    ],
  },
  run: async (deps, input, actor, via) => {
    if ('untilItem' in input || 'untilPullRequest' in input)
      return setCondition(deps, input, recordedActorName(actor, via));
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
    .min(1)
    .describe(HELD_PROJECT),
  item: holdItemField,
  ...reasonField,
});
export const allowHoldResultSchema = z.object({
  allows: z.array(holdAllowSchema),
  alreadySet: z.boolean(),
  ...opened,
});

/**
 * Allow the scope through every broader hold that keeps it, one allow per hold. Nothing
 * changes (`alreadySet`) when it already was. No allow excepts a condition (`conditional`).
 */
const holdAllow = operation(operatorDeclarations.holdAllow, {
  input: allowHoldInputSchema,
  result: allowHoldResultSchema,
  refusals: {
    set: holdRefusals,
    codes: ['unknown_project', 'project_ambiguous', 'held', 'not_held', 'conditional'],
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
      if (
        error instanceof HoldRefusedError &&
        (error.code === 'held' || error.code === 'not_held' || error.code === 'conditional')
      )
        return refuse({ code: error.code, message: error.message });
      throw error;
    }
  },
});

const setIdField = {
  setId: z
    .string()
    .min(1)
    .optional()
    .describe(
      "Withdraw only the scope's hold whose setId, as the hold list shows it, is this one; a condition (untilItem, untilPullRequest) is withdrawn only this way"
    ),
};
export const withdrawHoldInputSchema = z.union(
  [
    z.strictObject({ ...projectScope, ...setIdField }),
    z.strictObject({ ...installScope, ...setIdField }),
    z.strictObject({
      run: z
        .string()
        .min(1)
        .describe(
          'The ended run whose hold to withdraw: the engine held it because its commands were not confirmed stopped, so withdraw it once you have stopped them'
        ),
      ...setIdField,
    }),
  ],
  {
    error: 'Name one scope: project (and item in it), install: true for the whole install, or run.',
  }
);

/** Why a withdrawal removed nothing, with each condition on the scope and the call that removes it. */
async function nothingToWithdraw(
  deps: HoldDeps,
  { target, project }: { target: HoldTarget; project: RegisteredProject | null },
  setId: string | undefined
): Promise<string> {
  const scope = describeHoldTarget(target, project);
  if (setId !== undefined) return `No hold on ${scope} is the set ${setId}; nothing was withdrawn.`;
  const conditions = (await deps.holds.store.listHolds()).holds.filter(
    ({ until, target: held }) =>
      until !== null &&
      held.scope === 'item' &&
      target.scope === 'item' &&
      held.item.projectKey === target.projectKey &&
      held.item.key === target.key
  );
  return conditions.length === 0
    ? `Nothing is held or allowed on ${scope}.`
    : `${scope} has no hold or allow of its own. What holds it ends by itself, and is withdrawn only by its setId: ${describeConditionWithdrawals(conditions)}`;
}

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
 * `setId`, only the scope's hold or condition that is that set: the store compares and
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
        message: await nothingToWithdraw(deps, resolved, input.setId),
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
