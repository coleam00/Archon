/**
 * Setting an item's title (`archon item title-set`) and setting or withdrawing its priority
 * (`archon item priority-set`, `archon item priority-withdraw`). The implementations of their
 * declarations in `./operator-declarations`; the operator table holds them.
 *
 * A title is what readers see beside the key; setting it again replaces it. A queued start of
 * an item with priority, or of an item `part_of` one, goes ahead of every queued start
 * without priority on its resource and host at the next drain, in the order of the priority list
 * (`itemPriorityList`); a slot already held is never taken. A
 * title or a priority may be set before the item has a run, so both write the item on first
 * use. Withdrawing never creates one.
 */
import { itemPrioritySchema } from '@archon/workflows/schemas/item-priority';
import {
  itemKeySchema,
  itemTitleSchema,
  workflowItemSchema,
} from '@archon/workflows/schemas/workflow-run';
import { shellWord } from '@archon/paths/shell-word';
import { ItemPriorityRefusedError, type IWorkflowStore } from '@archon/workflows/store';
import { z } from 'zod';
import type { RegisteredProjectRef } from './attention-queue';
import { itemOrderEntries } from './item-order-operation';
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

export type ItemDeps = RunTargetDeps & {
  items: {
    store: Pick<IWorkflowStore, 'recordItemTitle' | 'setItemPriority' | 'withdrawItemPriority'>;
  };
};

/** The refusals of a write that names its item and writes it on first use. */
export const itemRefusals = refusalSet({
  name: 'ItemRefusal',
  schema: z.discriminatedUnion('code', [
    /** Only the operator or an admin may write an item: nobody started it. */
    notPermittedRefusalSchema,
    unknownProjectRefusalSchema,
    projectAmbiguousRefusalSchema,
    inputInvalidRefusalSchema,
  ]),
  byCode: {
    ...notPermittedRefusals,
    ...projectTargetRefusals,
  },
});

const message = z.string();

export const itemPrioritySetRefusals = refusalSet({
  name: 'ItemPrioritySetRefusal',
  schema: z.discriminatedUnion('code', [
    notPermittedRefusalSchema,
    unknownProjectRefusalSchema,
    projectAmbiguousRefusalSchema,
    unknownItemRefusalSchema,
    z.object({ code: z.literal('no_priority'), message }),
    z.object({ code: z.literal('shares_place'), message }),
    inputInvalidRefusalSchema,
  ]),
  byCode: {
    ...notPermittedRefusals,
    ...projectTargetRefusals,
    unknown_item: {
      kind: 'unknown',
      meaning: 'The project has no item with the key given as before. Nothing was set.',
    },
    no_priority: {
      kind: 'conflict',
      meaning:
        'The item given as before has no priority, so it has no place to go in front of. Nothing was set.',
    },
    shares_place: {
      kind: 'conflict',
      meaning:
        'The item given as before is the item itself or is part_of it, so it always takes its place. Nothing was set.',
    },
  },
});

export const itemPriorityWithdrawRefusals = refusalSet({
  name: 'ItemPriorityWithdrawRefusal',
  schema: z.discriminatedUnion('code', [
    notPermittedRefusalSchema,
    unknownProjectRefusalSchema,
    projectAmbiguousRefusalSchema,
    /** A clear never creates an item. */
    unknownItemRefusalSchema,
    inputInvalidRefusalSchema,
  ]),
  byCode: {
    ...notPermittedRefusals,
    ...projectTargetRefusals,
    ...itemTargetRefusals,
  },
});

const itemRefSchema = z.object({ projectKey: z.string(), key: z.string() });

const operation = operationOver<ItemDeps>();

const itemTitleSet = operation(operatorDeclarations.itemTitleSet, {
  input: itemTargetSchema.extend({ title: itemTitleSchema }),
  result: z.object({ item: workflowItemSchema }),
  refusals: { set: itemRefusals, codes: ['unknown_project', 'project_ambiguous'] },
  run: async (deps, input) => {
    const project = await resolveTargetProject(deps.runTargets.codebases, input.project);
    if (!project.ok) return itemRefusals.refuse(project.refusal);
    const item = await deps.items.store.recordItemTitle({
      projectKey: project.project.key,
      key: input.item,
      title: input.title,
    });
    return { ok: true, result: { item } };
  },
});

/** Why the item cannot go in front of `before`, an item of `project`, and what to do about it. */
function beforeRefusal(
  code: ItemPriorityRefusedError['code'],
  { item, before, project }: { item: string; before: string; project: RegisteredProjectRef }
) {
  switch (code) {
    case 'unknown_item':
      return unknownItemRefusal(project, before);
    case 'no_priority': {
      const { name, cli } = operatorDeclarations.itemPrioritySet;
      return {
        code,
        message:
          `Item '${before}' in project ${project.name} has no priority, so '${item}' goes ahead of it with priority alone: leave before out. ` +
          `To order both, give '${before}' priority first with ${name} ` +
          `(on the CLI: \`archon ${cli.command.join(' ')} --project ${shellWord(project.codebaseId)} --item ${shellWord(before)}\`). Nothing was set.`,
      };
    }
    case 'shares_place':
      return {
        code,
        message: `Item '${before}' is '${item}' itself or is part_of it, so it always takes the place of '${item}'. Name an item outside it. Nothing was set.`,
      };
  }
}

const itemPrioritySet = operation(operatorDeclarations.itemPrioritySet, {
  input: itemTargetSchema
    .extend({
      before: itemKeySchema
        .optional()
        .describe('Put the item in front of this one, which has priority'),
      beforeProject: z
        .string()
        .min(1)
        .optional()
        .describe("With before: the project that item is in, when it is not the item's own"),
    })
    .refine(input => input.before !== undefined || input.beforeProject === undefined, {
      message: 'beforeProject names the project of before, so give before with it',
    }),
  result: z.object({ item: itemRefSchema, priority: itemPrioritySchema }),
  refusals: {
    set: itemPrioritySetRefusals,
    codes: ['unknown_project', 'project_ambiguous', 'unknown_item', 'no_priority', 'shares_place'],
  },
  run: async (deps, input) => {
    const { codebases } = deps.runTargets;
    const { store } = deps.items;
    const project = await resolveTargetProject(codebases, input.project);
    if (!project.ok) return itemPrioritySetRefusals.refuse(project.refusal);
    const item = { projectKey: project.project.key, key: input.item };
    const { before } = input;
    if (before === undefined)
      return { ok: true, result: { item, priority: await store.setItemPriority(item) } };
    const other =
      input.beforeProject === undefined
        ? project
        : await resolveTargetProject(codebases, input.beforeProject);
    if (!other.ok) return itemPrioritySetRefusals.refuse(other.refusal);
    try {
      const priority = await store.setItemPriority({
        ...item,
        before: { projectKey: other.project.key, key: before },
      });
      return { ok: true, result: { item, priority } };
    } catch (error) {
      if (!(error instanceof ItemPriorityRefusedError)) throw error;
      return itemPrioritySetRefusals.refuse(
        beforeRefusal(error.code, { item: input.item, before, project: other.project })
      );
    }
  },
});

const itemPriorityWithdraw = operation(operatorDeclarations.itemPriorityWithdraw, {
  input: itemTargetSchema,
  // Null when the item has none left; still set when an item it is part_of gives it priority.
  result: z.object({ item: itemRefSchema, priority: itemPrioritySchema.nullable() }),
  refusals: {
    set: itemPriorityWithdrawRefusals,
    codes: ['unknown_project', 'project_ambiguous', 'unknown_item'],
  },
  run: async (deps, input) => {
    const project = await resolveTargetProject(deps.runTargets.codebases, input.project);
    if (!project.ok) return itemPriorityWithdrawRefusals.refuse(project.refusal);
    const item = { projectKey: project.project.key, key: input.item };
    const withdrawn = await deps.items.store.withdrawItemPriority(item);
    if (withdrawn === null)
      return itemPriorityWithdrawRefusals.refuse(unknownItemRefusal(project.project, input.item));
    return { ok: true, result: { item, priority: withdrawn.priority } };
  },
});

/** The item title and priority operations; each is an entry on the operator table. */
export const itemOperationEntries = {
  ...itemOrderEntries,
  itemTitleSet,
  itemPrioritySet,
  itemPriorityWithdraw,
} as const;
