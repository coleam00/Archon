/**
 * Setting an item's title (`archon item title-set`) and setting or withdrawing its priority
 * (`archon item priority-set`, `archon item priority-withdraw`). The implementations of their
 * declarations in `./operator-declarations`; the operator table holds them.
 *
 * A title is what readers see beside the key; setting it again replaces it. A queued start of
 * an item with priority, or of an item `part_of` one, goes ahead of every ordinary queued
 * start on its resource and host at the next drain; a slot already held is never taken. A
 * title or a priority may be set before the item has a run, so both write the item on first
 * use. Withdrawing never creates one.
 */
import { itemPrioritySchema } from '@archon/workflows/schemas/item-priority';
import { itemTitleSchema, workflowItemSchema } from '@archon/workflows/schemas/workflow-run';
import type { IWorkflowStore } from '@archon/workflows/store';
import { z } from 'zod';
import { itemOrderEntries } from './item-order-operation';
import { inputInvalidRefusalSchema, operationOver, refusalSet } from './operation';
import { operatorDeclarations } from './operator-declarations';
import { notPermittedRefusalSchema } from './run-authorization';
import {
  itemTargetRefusalKinds,
  itemTargetSchema,
  projectAmbiguousRefusalSchema,
  projectTargetRefusalKinds,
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
  kinds: { not_permitted: 'forbidden', ...projectTargetRefusalKinds, input_invalid: 'invalid' },
  described: {
    forbidden: 'Only the operator or an admin may write an item',
    unknown: 'No project matches the target',
    invalid: 'The project name is shared by several projects, or the input is not valid',
  },
});

export const itemPriorityWithdrawRefusals = refusalSet({
  name: 'ItemPriorityWithdrawRefusal',
  schema: z.discriminatedUnion('code', [
    notPermittedRefusalSchema,
    unknownProjectRefusalSchema,
    projectAmbiguousRefusalSchema,
    /** The project has no item under the key; a clear never creates one. */
    unknownItemRefusalSchema,
    inputInvalidRefusalSchema,
  ]),
  kinds: {
    not_permitted: 'forbidden',
    ...projectTargetRefusalKinds,
    ...itemTargetRefusalKinds,
    input_invalid: 'invalid',
  },
  described: {
    forbidden: 'Only the operator or an admin may withdraw an item priority',
    unknown: 'No project, or no item in it, matches the target',
    invalid: 'The project name is shared by several projects, or the input is not an item target',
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

const itemPrioritySet = operation(operatorDeclarations.itemPrioritySet, {
  input: itemTargetSchema,
  result: z.object({ item: itemRefSchema, priority: itemPrioritySchema }),
  refusals: { set: itemRefusals, codes: ['unknown_project', 'project_ambiguous'] },
  run: async (deps, input) => {
    const project = await resolveTargetProject(deps.runTargets.codebases, input.project);
    if (!project.ok) return itemRefusals.refuse(project.refusal);
    const item = { projectKey: project.project.key, key: input.item };
    const priority = await deps.items.store.setItemPriority(item);
    return { ok: true, result: { item, priority } };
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
