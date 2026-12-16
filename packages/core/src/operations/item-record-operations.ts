/**
 * Recording an item's change and its merge (`archon item change-record`, `archon item
 * merge-record`), the two forge facts an item carries. The implementations of their
 * declarations in `./operator-declarations`; the store owns what each write does to the item.
 *
 * A run's end on the item reads the forge through its change and records a merge the forge
 * reports (`observeItemMerge`). `recordChange` and `recordMerge` in `archon:script` reach these
 * entries with the project and key of the run's own item.
 */
import { itemChangeSchema } from '@archon/workflows/schemas/item-change';
import {
  itemMergeAtSchema,
  itemMergeChangeSchema,
  itemMergeCommitSchema,
  itemMergeRecordedSchema,
} from '@archon/workflows/schemas/item-merge';
import type { IWorkflowStore } from '@archon/workflows/store';
import { z } from 'zod';
import { itemAct } from './item-act';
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

export type ItemRecordDeps = RunTargetDeps & {
  itemRecords: {
    store: Pick<IWorkflowStore, 'recordItemChange' | 'recordItemMerge' | 'getWorkflowRun'>;
  };
};

export const itemChangeRecordRefusals = refusalSet({
  name: 'ItemChangeRecordRefusal',
  schema: z.discriminatedUnion('code', [
    notPermittedRefusalSchema,
    unknownProjectRefusalSchema,
    projectAmbiguousRefusalSchema,
    inputInvalidRefusalSchema,
  ]),
  kinds: { not_permitted: 'forbidden', ...projectTargetRefusalKinds, input_invalid: 'invalid' },
  described: {
    forbidden: "Only the operator or an admin may record an item's change",
    unknown: 'No project matches the target',
    invalid:
      'The project name is shared by several projects, or the input is not a project, an item and a change of 1 to 2048 characters',
  },
});

export const itemMergeRecordRefusals = refusalSet({
  name: 'ItemMergeRecordRefusal',
  schema: z.discriminatedUnion('code', [
    notPermittedRefusalSchema,
    unknownProjectRefusalSchema,
    projectAmbiguousRefusalSchema,
    /** A merge never creates an item. */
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
    forbidden: "Only the operator or an admin may record an item's merge",
    unknown: 'No project matches the target, or the project has no item under the key',
    invalid:
      'The project name is shared by several projects, or the input is not a project, an item, a change, an ISO time with an offset and a full lowercase commit hash',
  },
});

const operation = operationOver<ItemRecordDeps>();

/** Record the item's change, writing the item on first use; recording again replaces it. */
const itemChangeRecord = operation(operatorDeclarations.itemChangeRecord, {
  input: itemTargetSchema.extend({ change: itemMergeChangeSchema }),
  result: itemChangeSchema,
  refusals: { set: itemChangeRecordRefusals, codes: ['unknown_project', 'project_ambiguous'] },
  run: async (deps, input, actor, via) => {
    const { store } = deps.itemRecords;
    const project = await resolveTargetProject(deps.runTargets.codebases, input.project);
    if (!project.ok) return itemChangeRecordRefusals.refuse(project.refusal);
    const { fromRun } = await itemAct(store, actor, via);
    const result = await store.recordItemChange({
      projectKey: project.project.key,
      key: input.item,
      change: input.change,
      fromRun,
    });
    return { ok: true, result };
  },
});

/**
 * Record that the item's change merged. Recorded once: a second report keeps the first and
 * returns it with `recorded: false`. It writes only the merge; a run's forge reads
 * (`recordForgeMerge`) are what also fill a missing landing branch.
 */
const itemMergeRecord = operation(operatorDeclarations.itemMergeRecord, {
  input: itemTargetSchema.extend({
    change: itemMergeChangeSchema,
    at: itemMergeAtSchema,
    commit: itemMergeCommitSchema.optional(),
  }),
  result: itemMergeRecordedSchema,
  refusals: {
    set: itemMergeRecordRefusals,
    codes: ['unknown_project', 'project_ambiguous', 'unknown_item'],
  },
  run: async (deps, input, actor, via) => {
    const { store } = deps.itemRecords;
    const project = await resolveTargetProject(deps.runTargets.codebases, input.project);
    if (!project.ok) return itemMergeRecordRefusals.refuse(project.refusal);
    const act = await itemAct(store, actor, via);
    const result = await store.recordItemMerge({
      projectKey: project.project.key,
      key: input.item,
      change: input.change,
      commit: input.commit ?? null,
      at: input.at,
      via: act.via,
      fromRun: act.fromRun,
    });
    if (result === null)
      return itemMergeRecordRefusals.refuse(unknownItemRefusal(project.project, input.item));
    return { ok: true, result };
  },
});

/** The item record operations; each is an entry on the operator table. */
export const itemRecordOperationEntries = { itemChangeRecord, itemMergeRecord } as const;
