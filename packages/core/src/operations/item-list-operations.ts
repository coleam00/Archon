/**
 * Listing a project's items by where they stand now (`archon item list`): the implementation
 * of its declaration in `./operator-declarations`; the operator table holds it. Every item of
 * the project, run or not, is placed by the one standing rule (`readItemList`, through
 * `placeItem`), and each is a short entry: its priority, its standing, its run and what it waits
 * on. Without `state` it keeps the items not settled (`UNSETTLED_STANDING_STATES`): in
 * flight, or waiting on a decision. `archon workflow items` stays the windowed history read: the
 * items with a run started in a window, each whole.
 *
 * The priority list (`archon item priority-list`) reads the items of every project that have their
 * own priority, in the order their starts go, without the finished ones (`readPriorityList`).
 */
import {
  itemListSchema,
  priorityListSchema,
  readItemList,
  readPriorityList,
  type ItemListSource,
  type PriorityListSource,
} from '@archon/workflows/item-list';
import { ITEM_STANDING_STATES, UNSETTLED_STANDING_STATES } from '@archon/workflows/item-standing';
import { z } from 'zod';
import { inputInvalidRefusalSchema, operationOver, refusalSet } from './operation';
import { operatorDeclarations } from './operator-declarations';
import {
  projectAmbiguousRefusalSchema,
  projectTargetRefusals,
  resolveTargetProject,
  unknownProjectRefusalSchema,
  type RunTargetDeps,
} from './run-target';

export const itemListRefusals = refusalSet({
  name: 'ItemListRefusal',
  schema: z.discriminatedUnion('code', [
    unknownProjectRefusalSchema,
    projectAmbiguousRefusalSchema,
    inputInvalidRefusalSchema,
  ]),
  byCode: {
    ...projectTargetRefusals,
  },
});

/** Anyone may read where a project's items stand. */
const itemList = operationOver<{
  queue: ItemListSource;
  runTargets: Pick<RunTargetDeps['runTargets'], 'codebases'>;
}>()(operatorDeclarations.itemList, {
  input: z.object({
    project: z.string().min(1),
    state: z.array(z.enum(ITEM_STANDING_STATES)).min(1).optional(),
  }),
  result: itemListSchema,
  refusals: { set: itemListRefusals, codes: ['unknown_project', 'project_ambiguous'] },
  run: async (deps, input) => {
    const resolved = await resolveTargetProject(deps.runTargets.codebases, input.project);
    if (!resolved.ok) return itemListRefusals.refuse(resolved.refusal);
    const states = input.state ?? UNSETTLED_STANDING_STATES;
    return {
      ok: true,
      result: await readItemList(deps.queue, resolved.project.key, states),
    };
  },
});

/** Anyone may read the order of the items with priority. */
const itemPriorityList = operationOver<{ queue: PriorityListSource }>()(
  operatorDeclarations.itemPriorityList,
  {
    input: z.strictObject({}),
    result: priorityListSchema,
    refusals: { set: itemListRefusals, codes: [] },
    run: async deps => ({ ok: true, result: await readPriorityList(deps.queue) }),
  }
);

/** The item list operations; each is an entry on the operator table. */
export const itemListOperationEntries = { itemList, itemPriorityList } as const;
