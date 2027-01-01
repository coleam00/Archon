/**
 * Ending an item (`archon item end`): the statement that nothing more will happen on it. The
 * implementation of its declaration in `./operator-declarations`; the operator table holds it,
 * and its `admin` permission is the one check of who may end an item.
 *
 * An end records who said it (`itemAct`): a signed-in user, the operator under a declared name
 * (`--as` on the CLI, an operator token over HTTP), or else the install operator. The store refuses while a step, a
 * queued start of a step, an ask or a wait on the item is live (`ItemEndRefusedError`). A
 * trigger start not yet prepared has no role (`ItemStart`), so it refuses nothing; once it is
 * prepared as a step it opens the end as any new step does. While the end holds, the refused
 * starts already on the item leave attention (`refusedStartItems`); the result names them. A
 * start refused after the end is not hidden: the end did not see it.
 */
import { refusedStartRef } from '@archon/workflows/attention-item-refs';
import {
  ItemEndRefusedError,
  itemEndBlockerSchema,
  itemEndSchema,
  type ItemEnd,
} from '@archon/workflows/schemas/item-end';
import type { IWorkflowStore } from '@archon/workflows/store';
import { startIdSchema } from '@archon/workflows/schemas/start-id';
import { z } from 'zod';
import { itemAct } from './item-act';
import { inputInvalidRefusalSchema, operationOver, refusalSet } from './operation';
import { operatorDeclarations } from './operator-declarations';
import { notPermittedRefusalSchema, notPermittedRefusals } from './run-authorization';
import {
  itemTargetRefusals,
  itemTargetSchema,
  projectAmbiguousRefusalSchema,
  projectTargetRefusals,
  resolveTargetProject,
  unknownItemRefusal,
  unknownItemRefusalSchema,
  unknownProjectRefusalSchema,
  type RunTargetDeps,
} from './run-target';

export type ItemEndDeps = RunTargetDeps & {
  itemEnds: {
    store: Pick<
      IWorkflowStore,
      'getItemRuns' | 'recordItemEnd' | 'getWorkflowRun' | 'listRefusedStarts'
    >;
  };
};

export const itemEndRefusals = refusalSet({
  name: 'ItemEndRefusal',
  schema: z.discriminatedUnion('code', [
    notPermittedRefusalSchema,
    unknownProjectRefusalSchema,
    projectAmbiguousRefusalSchema,
    /** Ending never creates an item. */
    unknownItemRefusalSchema,
    z.object({
      code: z.literal('item_active'),
      message: z.string(),
      blocker: itemEndBlockerSchema,
    }),
    inputInvalidRefusalSchema,
  ]),
  byCode: {
    ...notPermittedRefusals,
    ...projectTargetRefusals,
    ...itemTargetRefusals,
    item_active: {
      kind: 'conflict',
      meaning:
        'A run, a queued start, an ask or a wait on the item is still open. blocker names it; settle it first.',
    },
  },
});

/**
 * A refused start on the ended item. It leaves attention while the end holds. Work that opens
 * the item clears it too (`refusalStanding`), unless an event made the start or a sibling
 * binding of the same event started that work: the refusal is then outstanding again.
 */
const endedRefusedStartSchema = z.object({
  ref: z.string(),
  startId: startIdSchema,
  receiptId: z.string(),
  bindingId: z.string(),
  /** Null when its stored intent does not read. */
  workflow: z.string().nullable(),
  refusedAt: z.string(),
});

export const itemEndResultSchema = z.object({
  end: itemEndSchema,
  item: z.object({ projectKey: z.string(), key: z.string() }),
  /** The refused starts on the item when it ended, which leave attention while the end holds. */
  refusedStarts: z.array(endedRefusedStartSchema),
});

const operation = operationOver<ItemEndDeps>();

/** End the item the target names; the item must exist and nothing on it may be live. */
const itemEnd = operation(operatorDeclarations.itemEnd, {
  input: itemTargetSchema.extend({
    reason: z
      .string()
      .refine(reason => reason.trim() !== '', 'An end needs a reason.')
      .describe('Why nothing more will happen on the item'),
  }),
  result: itemEndResultSchema,
  refusals: {
    set: itemEndRefusals,
    codes: ['unknown_project', 'project_ambiguous', 'unknown_item', 'item_active'],
  },
  run: async (deps, input, actor, via) => {
    const { store } = deps.itemEnds;
    const act = await itemAct(store, actor, via);
    const project = await resolveTargetProject(deps.runTargets.codebases, input.project);
    if (!project.ok) return itemEndRefusals.refuse(project.refusal);
    // The raw read, not `readTargetItem`: an end needs no readable run.
    const found = await store.getItemRuns(project.project.key, input.item);
    if (found === null)
      return itemEndRefusals.refuse(unknownItemRefusal(project.project, input.item));
    // Read before the write: the refused starts that still stop the item, which the end hides.
    // After it, the store lists none, since the end holds over each of them.
    const refusedStarts = (await store.listRefusedStarts())
      .filter(start => start.item?.id === found.item.id)
      .map(({ startId, receiptId, bindingId, workflow, refusedAt }) => ({
        ref: refusedStartRef(receiptId, bindingId),
        startId,
        receiptId,
        bindingId,
        workflow,
        refusedAt,
      }));
    let end: ItemEnd;
    try {
      end = await store.recordItemEnd({
        itemId: found.item.id,
        key: input.item,
        reason: input.reason,
        ...act,
      });
    } catch (error) {
      if (!(error instanceof ItemEndRefusedError)) throw error;
      return itemEndRefusals.refuse({
        code: 'item_active',
        message: error.message,
        blocker: error.blocker,
      });
    }
    return {
      ok: true,
      result: { end, item: { projectKey: project.project.key, key: input.item }, refusedStarts },
    };
  },
});

/** The item end operation; an entry on the operator table. */
export const itemEndOperationEntries = { itemEnd } as const;
