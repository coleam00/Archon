/**
 * Holds (`archon hold set|allow|withdraw`): what keeps a new run from starting.
 *
 * A hold has a scope: the install, one project, or one item, which also covers every item
 * `part_of` it through active links, at any depth. An allow on a project or item is an
 * exception to one broader hold that covered it when the allow was set, and ends with that
 * hold: a hold set later covers the scope again. A start is kept by every hold on its chain
 * (install, its project, its item and the items it is part of) that no allow on its chain
 * excepts. A hold never stops or pauses work already running.
 *
 * A condition (`until`) is a hold on an item that ends by itself: it keeps the item until what it
 * names is so: another item has landed, or a pull request has merged. Every read judges it afresh
 * and nothing stores the answer: one that is met keeps nothing, and the next host pass removes it
 * (`liftMetHolds`). It is stored apart from the hold an operator ends, so an item can have that
 * hold and several conditions, and all must be gone or met. No allow excepts a condition.
 *
 * A run hold is the engine's, not an operator's: it is set when a run ended without its host
 * process trees confirmed gone (`endRunProcessTrees`), so its commands may still write its
 * checkout. It keeps no start by its chain. It keeps the ended run's resource slots and its
 * checkout occupied, as a running run occupies them, until an operator who has stopped what
 * was left withdraws it (`archon hold withdraw --run <id>`).
 */
import { z } from 'zod';
import {
  projectLabel,
  projectSelector,
  registeredProjectSchema,
  type RegisteredProject,
} from './registered-project';
import { preparationRetrySchema } from './preparation-retry';
import { startIdSchema } from './start-id';
import { workflowItemSchema } from './workflow-run';

/** The id the install hold reads with: one install hold, told apart over time by `setAt`. */
export const INSTALL_HOLD_ID = 'install';

/** The registered project that has the scope's project key now; null when none does. */
const project = registeredProjectSchema.nullable();
const projectScopeSchema = z.object({
  scope: z.literal('project'),
  projectKey: z.string(),
  project,
});
const itemScopeSchema = z.object({ scope: z.literal('item'), item: workflowItemSchema, project });

/**
 * What a hold or an allow covers. An item scope covers the items `part_of` it too. A run scope
 * covers the slots and checkout of one ended run (see the module doc).
 */
export const holdScopeSchema = z.discriminatedUnion('scope', [
  z.object({ scope: z.literal('install') }),
  projectScopeSchema,
  itemScopeSchema,
  z.object({ scope: z.literal('run'), runId: z.string() }),
]);
export type HoldScope = z.infer<typeof holdScopeSchema>;

/**
 * What the last read of a condition found: `not_yet` and `cannot` keep the start, `met` keeps
 * nothing (`keepingHolds`). `cannot` means it can no longer become so, which attention asks about
 * (`unmet_hold`); it is read again each time, so it returns to `not_yet` when the facts change.
 * A fact that does not read is `not_yet`. `why` says it in words and never carries a time, so two
 * reads of the same facts compare equal; `at` is when they were read.
 */
const holdReadSchema = z.object({
  answer: z.enum(['not_yet', 'met', 'cannot']),
  why: z.string(),
  at: z.string().datetime(),
});
export type HoldRead = z.infer<typeof holdReadSchema>;

const itemLandedSchema = z.object({
  kind: z.literal('item_landed'),
  /** The awaited item (`readLanded` says what landed means). */
  item: workflowItemSchema,
  read: holdReadSchema,
});

const pullRequestMergedSchema = z.object({
  kind: z.literal('pull_request_merged'),
  /** The awaited pull request's URL. */
  pullRequest: z.string(),
  /** `at` is when the forge was last asked about it, answered or not. */
  read: holdReadSchema,
});

/**
 * What a condition waits for. `unreadable` is a stored condition this version cannot judge, such
 * as a kind a newer version set: always `not_yet`, so it keeps the start.
 */
const holdUntilSchema = z.discriminatedUnion('kind', [
  itemLandedSchema,
  pullRequestMergedSchema,
  z.object({ kind: z.literal('unreadable'), read: holdReadSchema }),
]);
export type HoldUntil = z.infer<typeof holdUntilSchema>;

// No `meta({ id })` here: an id makes JSON Schema readers emit `$defs`, which the script API
// type generator does not read. The hold operations' declarations name the results for OpenAPI.
/** A hold on the install, a project or an item: no new run starts under it until it is withdrawn, or met when it has `until`, unless an allow excepts it. */
export const holdSchema = z.object({
  /** `install` for the install hold, else the hold's own id. */
  id: z.string(),
  target: holdScopeSchema,
  /** Who set it: the name an operator declared, a user's id, or the surface it came through. */
  setBy: z.string(),
  setAt: z.string().datetime(),
  reason: z.string().nullable(),
  /**
   * This set of the hold: a withdrawal that names it removes the hold only while it is still
   * this set, so a hold withdrawn and set again since is kept. The install hold's `id` is
   * always `install`, so this tells its sets apart. Null for an install hold an older binary set.
   */
  setId: z.string().nullable(),
  /** What the hold waits for, when it ends by itself; null for a hold only a withdrawal ends. */
  until: holdUntilSchema.nullable(),
});
export type Hold = z.infer<typeof holdSchema>;

/**
 * Why a condition needs a person (`readCondition`), one cause at a time: each has its own remedy
 * (`unmetHoldLines`). `item_ended` names the item that ended without a merge: the awaited one, or
 * the part it cannot land without. `pull_request_unreadable` names the item, the awaited one or a
 * part of it, whose recorded change cannot be read; null when the hold names the pull request
 * itself.
 */
const unmetHoldCauseSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('item_ended'), item: workflowItemSchema }),
  z.object({ kind: z.literal('pull_request_closed') }),
  z.object({ kind: z.literal('pull_request_unreadable'), item: workflowItemSchema.nullable() }),
  z.object({ kind: z.literal('waits_on_each_other') }),
]);
export type UnmetHoldCause = z.infer<typeof unmetHoldCauseSchema>;

/**
 * A condition that needs a person (`listUnmetHolds`), as attention lists it: the hold without its
 * read, whose time changes on every read, the cause, and why in words.
 */
export const unmetHoldSchema = z.object({
  hold: holdSchema.omit({ until: true }),
  until: z.discriminatedUnion('kind', [
    itemLandedSchema.omit({ read: true }),
    pullRequestMergedSchema.omit({ read: true }),
  ]),
  cause: unmetHoldCauseSchema,
  why: z.string(),
});
export type UnmetHold = z.infer<typeof unmetHoldSchema>;

/** An exception for a project or item (and the items part_of it) to one broader hold; it ends when that hold is withdrawn. */
export const holdAllowSchema = z.object({
  target: z.discriminatedUnion('scope', [projectScopeSchema, itemScopeSchema]),
  setBy: z.string(),
  setAt: z.string().datetime(),
  reason: z.string().nullable(),
  /** The broader hold this allow excepts; the allow ends when that hold is withdrawn. */
  excepts: holdSchema,
});
export type HoldAllow = z.infer<typeof holdAllowSchema>;

/** Every hold set, conditions among them, and every allow. */
export const holdsSchema = z.object({
  holds: z.array(holdSchema),
  allows: z.array(holdAllowSchema),
});
export type Holds = z.infer<typeof holdsSchema>;

/**
 * A scope an operator names to withdraw: an item by its key in its project, or an ended run.
 * Only the engine sets a run hold (`setRunHold`), so a set or an allow names a `SetTarget`.
 */
export type HoldTarget = SetTarget | { scope: 'run'; runId: string };

/** A scope an operator names to set a hold on. */
export type SetTarget =
  | { scope: 'install' }
  | { scope: 'project'; projectKey: string }
  | { scope: 'item'; projectKey: string; key: string };

/** A scope an allow can name: never the install, which nothing is broader than. */
export type AllowTarget = Exclude<SetTarget, { scope: 'install' }>;

/**
 * A start as a reader names it to ask which holds keep it: its project by key or by codebase,
 * and its item by id or by key in that project.
 */
export interface HoldStart {
  projectKey?: string | null;
  codebaseId?: string | null;
  itemId?: string | null;
  itemKey?: string | null;
}

/**
 * Where a start stands for the holds: its project (null when it has none) and every item on
 * its chain, its own and those it is `part_of`, at any depth. Items no hold or allow names
 * may be left out.
 */
export interface HoldChain {
  projectKey: string | null;
  itemIds: ReadonlySet<string>;
}

/** Whether `target` covers a start on `chain`. */
export function onChain(target: HoldScope | HoldAllow['target'], chain: HoldChain): boolean {
  if (target.scope === 'install') return true;
  if (target.scope === 'project') return target.projectKey === chain.projectKey;
  // A run hold occupies its run's slots and checkout; it keeps no start by its chain.
  if (target.scope === 'run') return false;
  return chain.itemIds.has(target.item.id);
}

/** Whether a hold is a condition that is met: it keeps nothing, and the next host pass removes it. */
export function isMetCondition(hold: Pick<Hold, 'until'>): boolean {
  return hold.until?.read.answer === 'met';
}

/**
 * The holds that keep a start on `chain`: each hold on the chain that no allow on the chain
 * excepts, but for a condition that is met. Empty when it may start.
 */
export function keepingHolds(state: Holds, chain: HoldChain): Hold[] {
  const excepted = new Set(
    state.allows.filter(allow => onChain(allow.target, chain)).map(allow => allow.excepts.id)
  );
  return state.holds.filter(
    hold => !isMetCondition(hold) && onChain(hold.target, chain) && !excepted.has(hold.id)
  );
}

/** How a hold or an allow names its scope: `the install`, `project <name>`, `item <key> in project <name>`, `run <id>`. */
export function describeHoldScope(target: HoldScope): string {
  if (target.scope === 'install' || target.scope === 'run') return describeHoldTarget(target, null);
  return target.scope === 'item'
    ? describeHoldTarget({ ...target.item, scope: 'item' }, target.project)
    : describeHoldTarget(target, target.project);
}

/** How an operator's target reads, as `describeHoldScope` words it. */
export function describeHoldTarget(target: HoldTarget, project: RegisteredProject | null): string {
  if (target.scope === 'install') return 'the install';
  if (target.scope === 'run') return `run ${target.runId}`;
  const named = `project ${projectLabel(target.projectKey, project)}`;
  return target.scope === 'project' ? named : `item ${target.key} in ${named}`;
}

/**
 * The CLI flags that name a hold's scope again, for a command an operator runs next:
 * `--install`, `--project <id>`, `--project <id> --item <key>` (`projectSelector`), or `--run <id>`.
 */
export function holdScopeFlags(target: HoldScope): string {
  if (target.scope === 'install') return '--install';
  if (target.scope === 'project')
    return `--project ${projectSelector(target.projectKey, target.project)}`;
  if (target.scope === 'run') return `--run ${target.runId}`;
  const { item, project } = target;
  return `--project ${projectSelector(item.projectKey, project)} --item ${item.key}`;
}

/** The command that withdraws this set of a hold, and not one set again since. */
export function withdrawHoldCommand(hold: Pick<Hold, 'target' | 'setId'>): string {
  return `archon hold withdraw ${holdScopeFlags(hold.target)}${hold.setId === null ? '' : ` --set-id ${hold.setId}`}`;
}

/**
 * The reason a run hold records (`setRunHold`): the run, its checkout, every process tree that
 * was not confirmed gone, and the command that withdraws it once they are stopped.
 */
export function runHoldReason(
  runId: string,
  workingPath: string | null,
  unconfirmed: readonly string[]
): string {
  const where = workingPath === null ? '' : ` in ${workingPath}`;
  return (
    `Run ${runId} ended without its host commands confirmed stopped${where}: ` +
    `${unconfirmed.join('; ')}. Its resource slots and checkout stay occupied. ` +
    `Stop those processes, then withdraw this hold: archon hold withdraw ${holdScopeFlags({ scope: 'run', runId })}`
  );
}

/** What a condition waits for: `item issue-12 to land`, `pull request <url> to merge`. */
export function describeAwaited(until: UnmetHold['until'] | HoldUntil): string {
  switch (until.kind) {
    case 'item_landed':
      return `item ${until.item.key} to land`;
    case 'pull_request_merged':
      return `pull request ${until.pullRequest} to merge`;
    case 'unreadable':
      return 'something this version of Archon cannot read';
  }
}

/**
 * `the hold on project sasha (set by x at t: reason)`; a condition also says what it waits for and
 * what its last read found. It leaves out when that read was: a waiting start compares this text to
 * tell whether anything changed.
 */
export function describeHold(hold: Hold): string {
  const reason = hold.reason === null ? '' : `: ${hold.reason}`;
  const waits =
    hold.until === null
      ? ''
      : `, which waits for ${describeAwaited(hold.until)} [${hold.until.read.why}]`;
  return `the hold on ${describeHoldScope(hold.target)}${waits} (set by ${hold.setBy} at ${hold.setAt}${reason})`;
}

/** `describeHold`, and when a condition was last read, for a reader who asks now. */
export function describeHoldRead(hold: Hold): string {
  return `${describeHold(hold)}${hold.until === null ? '' : `, read at ${hold.until.read.at}`}`;
}

/** Each condition with what withdraws it, for a refusal: a condition goes only by its set id. */
export function describeConditionWithdrawals(conditions: readonly Hold[]): string {
  return conditions
    .map(
      hold =>
        `${describeHold(hold)}, by holdWithdraw with setId ${String(hold.setId)} (on the CLI: \`${withdrawHoldCommand(hold)}\`)`
    )
    .join('; ');
}

/** Every hold that keeps a start, in one sentence. */
export function describeHolds(holds: readonly Hold[]): string {
  return holds.map(describeHold).join('; ');
}

/**
 * A start waiting to start, oldest first, with the holds that keep it now (`holds`, empty when
 * none does). `trigger` is a receipt binding not yet prepared: its workflow source, project and
 * item are resolved, and admission or its `overlap` decides it, only once no hold keeps it.
 * `queued` is a request waiting for capacity, its item, its checkout or a hold. `codebaseId` is the
 * project recorded with the start, null when none was. `workflow`,
 * `cwd` and `itemKey` are null when the stored intent does not read.
 */
export const heldStartSchema = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('trigger'),
    holds: z.array(holdSchema),
    startId: startIdSchema,
    receiptId: z.string(),
    bindingId: z.string(),
    codebaseId: z.string().nullable(),
    hostId: z.string().nullable(),
    workflow: z.string().nullable(),
    cwd: z.string().nullable(),
    itemKey: z.string().nullable(),
    receivedAt: z.string(),
    /** The fault that stopped its last preparation; null when none did. */
    problem: z.string().nullable(),
    /** When it is prepared again after that fault; null when no time is set. */
    retry: preparationRetrySchema.nullable(),
  }),
  z.object({
    kind: z.literal('queued'),
    holds: z.array(holdSchema),
    startId: z.string(),
    requestId: z.string(),
    hostId: z.string(),
    resource: z.string(),
    workflow: z.string().nullable(),
    queuedAt: z.string(),
  }),
]);
export type HeldStart = z.infer<typeof heldStartSchema>;
