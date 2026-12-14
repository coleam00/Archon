/**
 * Recording and withdrawing a ruling on an item (`archon ruling record`, `archon ruling
 * withdraw`). The implementations of their declarations in `./operator-declarations`; the
 * operator table holds them, and its `admin` permission is the one check of who may rule.
 *
 * A ruling is a decision recorded without a question being asked. A stage that takes the
 * item's answers as a binding input (`{item: answers}`) receives them when its start is
 * caused, frozen into the start's intent. So a start already waiting on the item when a ruling
 * is recorded or withdrawn runs without that change, and the result names each such start
 * (`unreached`). The operations change no start: the report is for the operator to act on.
 */
import type { ItemStart } from '@archon/workflows/schemas/item-role';
import {
  ItemRulingNotFoundError,
  ItemRulingWithdrawnError,
  itemRulingSchema,
  type ItemRulingWritten,
} from '@archon/workflows/schemas/item-ruling';
import type { IWorkflowStore } from '@archon/workflows/store';
import { z } from 'zod';
import { itemAct } from './item-act';
import { inputInvalidRefusalSchema, operationOver, refusalSet } from './operation';
import { operatorDeclarations } from './operator-declarations';
import { notPermittedRefusalSchema } from './run-authorization';
import {
  itemTargetSchema,
  projectAmbiguousRefusalSchema,
  projectTargetRefusalKinds,
  resolveTargetProject,
  unknownProjectRefusalSchema,
  type RunTargetDeps,
} from './run-target';

export type RulingDeps = RunTargetDeps & {
  rulings: {
    store: Pick<
      IWorkflowStore,
      'recordItemRuling' | 'withdrawItemRuling' | 'getWorkflowRun' | 'listItemStarts'
    >;
  };
};

export const rulingRecordRefusals = refusalSet({
  name: 'RulingRecordRefusal',
  schema: z.discriminatedUnion('code', [
    /** Only the operator or an admin may rule: a ruling reaches every later run on the item. */
    notPermittedRefusalSchema,
    unknownProjectRefusalSchema,
    projectAmbiguousRefusalSchema,
    inputInvalidRefusalSchema,
  ]),
  kinds: { not_permitted: 'forbidden', ...projectTargetRefusalKinds, input_invalid: 'invalid' },
  described: {
    forbidden: 'Only the operator or an admin may record a ruling',
    unknown: 'No project matches the target',
    invalid:
      'The project name is shared by several projects, or the input is not a project, an item and non-blank text',
  },
});

export const rulingWithdrawRefusals = refusalSet({
  name: 'RulingWithdrawRefusal',
  schema: z.discriminatedUnion('code', [
    notPermittedRefusalSchema,
    /** No ruling has the id; a withdrawal's own record is not a ruling either. */
    z.object({ code: z.literal('unknown_ruling'), message: z.string() }),
    /** The ruling was already withdrawn; a withdrawal happens once. */
    z.object({ code: z.literal('already_withdrawn'), message: z.string() }),
    inputInvalidRefusalSchema,
  ]),
  kinds: {
    not_permitted: 'forbidden',
    unknown_ruling: 'unknown',
    already_withdrawn: 'conflict',
    input_invalid: 'invalid',
  },
  described: {
    forbidden: 'Only the operator or an admin may withdraw a ruling',
    unknown: 'No ruling has the id',
    conflict: 'The ruling was already withdrawn',
    invalid: 'The input is not a ruling id',
  },
});

/**
 * A start waiting on the item that a receipt caused before the ruling was recorded, or
 * withdrawn. Its inputs were fixed then, so a stage that takes the item's answers as a binding
 * input (`{item: answers}`) runs without the change, unless its trigger file changes first,
 * which rebuilds it from the item as it then stands. A stage that reads the item live
 * (`item()` in `archon:script`) sees the change. A queued start is stopped with
 * `archon trigger withdraw <requestId>`. Nothing withdraws an unprepared one: a hold on the
 * item (`archon hold set --project --item`) keeps it from starting.
 */
export const unreachedStartSchema = z.discriminatedUnion('phase', [
  z.object({
    phase: z.literal('queued'),
    requestId: z.string(),
    /** Null when its stored launch does not read. */
    workflow: z.string().nullable(),
    receivedAt: z.string(),
  }),
  z.object({
    phase: z.literal('unprepared'),
    receiptId: z.string(),
    bindingId: z.string(),
    /** Null when its stored intent does not read. */
    workflow: z.string().nullable(),
    receivedAt: z.string(),
  }),
]);
export type UnreachedStart = z.infer<typeof unreachedStartSchema>;

export const rulingResultSchema = z.object({
  /** The ruling as recorded, withdrawn or not. */
  ruling: itemRulingSchema,
  item: z.object({ projectKey: z.string(), key: z.string() }),
  /** Every start waiting on the item that was caused before the change; empty when none. */
  unreached: z.array(unreachedStartSchema),
});

/**
 * The starts of `starts` a receipt caused before `at`. A start no receipt caused (a hand start)
 * maps no item answers when it is caused, so it is never one.
 */
function unreachedBy(starts: readonly ItemStart[], at: string): UnreachedStart[] {
  const before = Date.parse(at);
  const unreached: UnreachedStart[] = [];
  for (const start of starts) {
    if (start.receivedAt === null || Date.parse(start.receivedAt) >= before) continue;
    const { workflow, receivedAt } = start;
    unreached.push(
      start.phase === 'queued'
        ? { phase: 'queued', requestId: start.requestId, workflow, receivedAt }
        : {
            phase: 'unprepared',
            receiptId: start.receiptId,
            bindingId: start.bindingId,
            workflow,
            receivedAt,
          }
    );
  }
  return unreached;
}

/** The result of a ruling write: the ruling, its item, and what waits on the item unreached. */
async function rulingResult(
  store: RulingDeps['rulings']['store'],
  { ruling, item }: ItemRulingWritten,
  at: string
): Promise<z.infer<typeof rulingResultSchema>> {
  // Read after the write, so a start caused meanwhile is either listed or carries the change.
  const starts = await store.listItemStarts(item.id);
  return {
    ruling,
    item: { projectKey: item.projectKey, key: item.key },
    unreached: unreachedBy(starts, at),
  };
}

const operation = operationOver<RulingDeps>();

/** Record a ruling on an item, writing the item on first use, as a start does. */
const rulingRecord = operation(operatorDeclarations.rulingRecord, {
  input: itemTargetSchema.extend({
    // The store refuses blank text too; here it is the caller's input_invalid.
    text: z.string().refine(text => text.trim() !== '', 'A ruling needs text.'),
  }),
  result: rulingResultSchema,
  refusals: { set: rulingRecordRefusals, codes: ['unknown_project', 'project_ambiguous'] },
  run: async (deps, input, actor, via) => {
    const { store } = deps.rulings;
    const project = await resolveTargetProject(deps.runTargets.codebases, input.project);
    if (!project.ok) return rulingRecordRefusals.refuse(project.refusal);
    const written = await store.recordItemRuling({
      projectKey: project.project.key,
      key: input.item,
      text: input.text,
      ...(await itemAct(store, actor, via)),
    });
    return { ok: true, result: await rulingResult(store, written, written.ruling.at) };
  },
});

/** Withdraw a ruling by its id; its record stays and says so. */
const rulingWithdraw = operation(operatorDeclarations.rulingWithdraw, {
  input: z.strictObject({ ruling: z.string().min(1) }),
  result: rulingResultSchema,
  refusals: { set: rulingWithdrawRefusals, codes: ['unknown_ruling', 'already_withdrawn'] },
  run: async (deps, input, actor, via) => {
    const { store } = deps.rulings;
    let written: ItemRulingWritten;
    try {
      written = await store.withdrawItemRuling({
        rulingId: input.ruling,
        ...(await itemAct(store, actor, via)),
      });
    } catch (error) {
      if (error instanceof ItemRulingNotFoundError)
        return rulingWithdrawRefusals.refuse({
          code: 'unknown_ruling',
          message: `No ruling '${input.ruling}'. An item's read lists its rulings with their ids: \`archon workflow runs --item <key> --json\` in its project, or \`GET /api/items\`.`,
        });
      if (error instanceof ItemRulingWithdrawnError)
        return rulingWithdrawRefusals.refuse({ code: 'already_withdrawn', message: error.message });
      throw error;
    }
    // A withdrawn ruling's record carries when it was withdrawn.
    const at = written.ruling.withdrawn?.at;
    if (at === undefined) throw new Error(`Ruling '${input.ruling}' does not read as withdrawn.`);
    return { ok: true, result: await rulingResult(store, written, at) };
  },
});

/** The ruling operations; each is an entry on the operator table. */
export const rulingOperationEntries = { rulingRecord, rulingWithdraw } as const;
