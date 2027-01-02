/**
 * Reading one item whole (`archon item get`): the implementation of its declaration in
 * `./operator-declarations`; the operator table holds it. It answers with the one read of an
 * item (`@archon/workflows/item-read`), named by its project and key or by a run on it.
 */
import { attentionQueueItemVariants } from '@archon/workflows/attention-queue';
import {
  itemReadSchema,
  readItem,
  readItemOfRun,
  type ItemReadSource,
} from '@archon/workflows/item-read';
import {
  refusedStartItems,
  type RefusedStartItemStore,
} from '@archon/workflows/queue-items-without-run';
import { z } from 'zod';
import type { RegisteredProjectRef } from './attention-queue';
import { inputInvalidRefusalSchema, operationOver, refusalSet } from './operation';
import { operatorDeclarations } from './operator-declarations';
import {
  itemTargetSchema,
  projectAmbiguousRefusalSchema,
  projectTargetRefusals,
  resolveTargetProject,
  runTargetByRunSchema,
  unknownItemRefusal,
  unknownItemRefusalSchema,
  unknownProjectRefusalSchema,
  type RunTargetDeps,
} from './run-target';

const unknownItemReadSchema = unknownItemRefusalSchema.extend({
  /** The refused starts that named the key: why an item that was asked for does not exist. */
  refused: z.array(attentionQueueItemVariants.refused_start),
});

const itemGetRefusals = refusalSet({
  name: 'ItemGetRefusal',
  schema: z.discriminatedUnion('code', [
    unknownProjectRefusalSchema,
    projectAmbiguousRefusalSchema,
    unknownItemReadSchema,
    z.object({ code: z.literal('no_item'), message: z.string() }),
    inputInvalidRefusalSchema,
  ]),
  byCode: {
    ...projectTargetRefusals,
    unknown_item: {
      kind: 'unknown',
      meaning:
        'The project has no item with this key. refused lists the starts for it that were refused before any was accepted.',
    },
    no_item: { kind: 'unknown', meaning: 'The run is on no item, or no run has this id.' },
  },
});

const itemGetInput = z.union(
  [
    runTargetByRunSchema.extend({
      run: runTargetByRunSchema.shape.run.describe(
        'In place of project and item: the full id of a run on the item'
      ),
    }),
    itemTargetSchema.extend({
      project: itemTargetSchema.shape.project.describe(
        'With item: the project the item is in, by id, name or key'
      ),
      item: itemTargetSchema.shape.item.describe("With project: the item's key"),
    }),
  ],
  { error: 'Name one item with project and item, or with run, the id of a run on it.' }
);

/** The refusal of a key no item has, with the project's refused starts that named it. */
async function unknownItem(
  store: RefusedStartItemStore,
  project: RegisteredProjectRef,
  key: string
): Promise<z.infer<typeof unknownItemReadSchema>> {
  const refused = (await refusedStartItems(store, key)).filter(
    start => start.project?.codebaseId === project.codebaseId
  );
  const { code, message } = unknownItemRefusal(project, key);
  return {
    code,
    message:
      refused.length === 0
        ? message
        : `${message} No accepted start has named it; refused lists the starts for it that were refused.`,
    refused,
  };
}

/** Anyone may read an item. */
const itemGet = operationOver<{
  queue: ItemReadSource & { store: RefusedStartItemStore };
  runTargets: Pick<RunTargetDeps['runTargets'], 'codebases'>;
}>()(operatorDeclarations.itemGet, {
  input: itemGetInput,
  result: itemReadSchema,
  refusals: {
    set: itemGetRefusals,
    codes: ['unknown_project', 'project_ambiguous', 'unknown_item', 'no_item'],
  },
  run: async ({ queue, runTargets }, input) => {
    if ('run' in input) {
      const read = await readItemOfRun(queue, input.run);
      return read === null
        ? itemGetRefusals.refuse({
            code: 'no_item',
            message: `Run ${input.run} is on no item, or no run has this id.`,
          })
        : { ok: true, result: read };
    }
    const resolved = await resolveTargetProject(runTargets.codebases, input.project);
    if (!resolved.ok) return itemGetRefusals.refuse(resolved.refusal);
    const read = await readItem(queue, resolved.project.key, input.item);
    return read === null
      ? itemGetRefusals.refuse(await unknownItem(queue.store, resolved.project, input.item))
      : { ok: true, result: read };
  },
});

/** The read of one item; an entry on the operator table. */
export const itemGetOperationEntries = { itemGet } as const;
