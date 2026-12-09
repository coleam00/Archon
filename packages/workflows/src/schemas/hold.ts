/**
 * Holds (`archon hold set|allow|lift`): what keeps a new run from starting.
 *
 * A hold has a scope: the install, one project, or one item, which also covers every item
 * `part_of` it through active links, at any depth. An allow on a project or item is an
 * exception to one broader hold that covered it when the allow was set, and ends with that
 * hold: a hold set later covers the scope again. A start is kept by every hold on its chain
 * (install, its project, its item and the items it is part of) that no allow on its chain
 * excepts. A hold never stops or pauses work already running.
 */
import { z } from 'zod';
import { workflowItemSchema } from './workflow-run';

/** The id the install hold reads with: one install hold, told apart over time by `setAt`. */
export const INSTALL_HOLD_ID = 'install';

/** What a hold or an allow covers. An item scope covers the items `part_of` it too. */
export const holdScopeSchema = z.discriminatedUnion('scope', [
  z.object({ scope: z.literal('install') }),
  z.object({ scope: z.literal('project'), projectKey: z.string() }),
  z.object({ scope: z.literal('item'), item: workflowItemSchema }),
]);
export type HoldScope = z.infer<typeof holdScopeSchema>;

export const holdSchema = z
  .object({
    /** `install` for the install hold, else the hold's own id. */
    id: z.string(),
    target: holdScopeSchema,
    /** The CLI identity that set it. */
    setBy: z.string(),
    setAt: z.string().datetime(),
    reason: z.string().nullable(),
  })
  .meta({
    id: 'Hold',
    description:
      'A hold on the install, a project or an item (and the items part_of it): no new run starts under it until it is lifted, unless an allow excepts it.',
  });
export type Hold = z.infer<typeof holdSchema>;

export const holdAllowSchema = z
  .object({
    target: z.discriminatedUnion('scope', [
      z.object({ scope: z.literal('project'), projectKey: z.string() }),
      z.object({ scope: z.literal('item'), item: workflowItemSchema }),
    ]),
    setBy: z.string(),
    setAt: z.string().datetime(),
    reason: z.string().nullable(),
    /** The broader hold this allow excepts; the allow ends when that hold is lifted. */
    excepts: holdSchema,
  })
  .meta({
    id: 'HoldAllow',
    description:
      'An exception for a project or item (and the items part_of it) to one broader hold. It ends when that hold is lifted.',
  });
export type HoldAllow = z.infer<typeof holdAllowSchema>;

export const holdsSchema = z
  .object({ holds: z.array(holdSchema), allows: z.array(holdAllowSchema) })
  .meta({ id: 'Holds', description: 'Every hold set on the install and every allow.' });
export type Holds = z.infer<typeof holdsSchema>;

/** A scope an operator names to set, allow or lift: an item by its key in its project. */
export type HoldTarget =
  | { scope: 'install' }
  | { scope: 'project'; projectKey: string }
  | { scope: 'item'; projectKey: string; key: string };

/** A scope an allow can name: never the install, which nothing is broader than. */
export type AllowTarget = Exclude<HoldTarget, { scope: 'install' }>;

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

function onChain(target: HoldScope, chain: HoldChain): boolean {
  if (target.scope === 'install') return true;
  if (target.scope === 'project') return target.projectKey === chain.projectKey;
  return chain.itemIds.has(target.item.id);
}

/**
 * The holds that keep a start on `chain`: each hold on the chain that no allow on the chain
 * excepts. Empty when it may start.
 */
export function keepingHolds(state: Holds, chain: HoldChain): Hold[] {
  const excepted = new Set(
    state.allows.filter(allow => onChain(allow.target, chain)).map(allow => allow.excepts.id)
  );
  return state.holds.filter(hold => onChain(hold.target, chain) && !excepted.has(hold.id));
}

/** How a hold or an allow names its scope: `the install`, `project <key>`, `item <key>`. */
export function describeHoldScope(target: HoldScope | HoldAllow['target']): string {
  if (target.scope === 'install') return 'the install';
  if (target.scope === 'project') return `project ${target.projectKey}`;
  return `item ${target.item.key}`;
}

/** `the hold on project sasha (set by x at t: reason)`. */
export function describeHold(hold: Hold): string {
  const reason = hold.reason === null ? '' : `: ${hold.reason}`;
  return `the hold on ${describeHoldScope(hold.target)} (set by ${hold.setBy} at ${hold.setAt}${reason})`;
}

/** Every hold that keeps a start, in one sentence. */
export function describeHolds(holds: readonly Hold[]): string {
  return holds.map(describeHold).join('; ');
}
