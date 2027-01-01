/**
 * Recording an item's change and its merge (`archon item change-record`, `archon item
 * merge-record`), the two forge facts an item carries. The implementations of their
 * declarations in `./operator-declarations`; the store owns what each write does to the item.
 *
 * A run's end on the item reads the forge through its change and records a merge the forge
 * reports (`observeItemMerge`). A run's `archon forge` call records the pull request it opened
 * or merged through these entries, as does `recordChange` and `recordMerge` in `archon:script`,
 * each with the project and key of the run's own item.
 */
import { InvalidBaseBranchError, validateBranchName } from '@archon/git';
import { recordForgeMerge } from '@archon/workflows/item-merge-record';
import { itemChangeNumberSchema, itemChangeSchema } from '@archon/workflows/schemas/item-change';
import {
  forgeMergeRecordSchema,
  itemMergeChangeSchema,
  itemMergeCommitSchema,
  itemMergeRecordedSchema,
} from '@archon/workflows/schemas/item-merge';
import { isoTime } from '@archon/provider-contract/iso-time';
import type { IWorkflowStore } from '@archon/workflows/store';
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

/** The change, for the change record and the merge record. */
const itemChange = itemMergeChangeSchema.describe(
  "The item's change, such as its pull request URL"
);

export type ItemRecordDeps = RunTargetDeps & {
  itemRecords: {
    store: Pick<
      IWorkflowStore,
      | 'recordItemChange'
      | 'recordItemMerge'
      | 'getWorkflowRun'
      | 'getItemRuns'
      | 'getItemLanding'
      | 'recordItemLanding'
    >;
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
  byCode: {
    ...notPermittedRefusals,
    ...projectTargetRefusals,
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
  byCode: {
    ...notPermittedRefusals,
    ...projectTargetRefusals,
    ...itemTargetRefusals,
  },
});

const operation = operationOver<ItemRecordDeps>();

/** Record the item's change, writing the item on first use; recording again replaces it. */
const itemChangeRecord = operation(operatorDeclarations.itemChangeRecord, {
  input: itemTargetSchema.extend({
    change: itemChange,
    number: itemChangeNumberSchema
      .optional()
      .describe(
        "The forge's number for the change, shown with it by the reads of runs and items; without it they show none"
      ),
  }),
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
      number: input.number ?? null,
      fromRun,
    });
    return { ok: true, result };
  },
});

/**
 * Record that the item's change merged. Recorded once: a second report keeps the first and
 * returns it with `recorded: false`, and one of the item's current change still makes its pull
 * request read as merged. Given the branch it landed on, the landing is recorded
 * too when the item has none, by the rule every forge-reported merge follows
 * (`recordForgeMerge`), and `outcome` says what was written.
 */
const itemMergeRecord = operation(operatorDeclarations.itemMergeRecord, {
  input: itemTargetSchema.extend({
    change: itemChange,
    at: isoTime({
      offset: true,
      error: 'must be an ISO time with an offset, such as 2026-11-02T10:00:00Z',
    }).describe('When the forge says the change merged, with an offset'),
    commit: itemMergeCommitSchema
      .optional()
      .describe('The full merge commit, when the forge gave one'),
    branch: z
      .string()
      .min(1)
      .optional()
      .describe(
        "The base branch the change landed on; recorded as the item's landing when it has none, never replacing one"
      ),
  }),
  result: itemMergeRecordedSchema.extend({
    outcome: forgeMergeRecordSchema
      .optional()
      .describe(
        'With a branch: recorded (merge and landing written), landing_kept (merge written, the existing landing kept) or already_recorded (the merge and landing the item has are kept)'
      ),
  }),
  refusals: {
    set: itemMergeRecordRefusals,
    codes: ['unknown_project', 'project_ambiguous', 'unknown_item', 'input_invalid'],
  },
  run: async (deps, input, actor, via) => {
    const { store } = deps.itemRecords;
    if (input.branch !== undefined) {
      try {
        await validateBranchName(input.branch);
      } catch (error) {
        if (!(error instanceof InvalidBaseBranchError)) throw error;
        return itemMergeRecordRefusals.refuse({
          code: 'input_invalid',
          message: `'${input.branch}' is not a valid branch name.`,
        });
      }
    }
    const project = await resolveTargetProject(deps.runTargets.codebases, input.project);
    if (!project.ok) return itemMergeRecordRefusals.refuse(project.refusal);
    const { via: recordedVia, fromRun } = await itemAct(store, actor, via);
    const source = { via: recordedVia, fromRun };
    const target = { projectKey: project.project.key, key: input.item };
    const facts = { change: input.change, commit: input.commit ?? null, at: input.at };
    if (input.branch === undefined) {
      const result = await store.recordItemMerge({ ...target, ...facts, ...source });
      if (result === null)
        return itemMergeRecordRefusals.refuse(unknownItemRefusal(project.project, input.item));
      return { ok: true, result };
    }
    const found = await store.getItemRuns(target.projectKey, target.key);
    if (found === null)
      return itemMergeRecordRefusals.refuse(unknownItemRefusal(project.project, input.item));
    const { merged, outcome } = await recordForgeMerge(
      store,
      found.item,
      { ...facts, branch: input.branch },
      source
    );
    return { ok: true, result: { ...merged, outcome } };
  },
});

/** The item record operations; each is an entry on the operator table. */
export const itemRecordOperationEntries = { itemChangeRecord, itemMergeRecord } as const;
