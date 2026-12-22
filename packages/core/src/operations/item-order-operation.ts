/**
 * Ordering an item by its forge URL (`archon item order --url`): the implementation of its
 * declaration in `./operator-declarations`, on the operator table.
 *
 * The URL names the repository, the repository its registered order binding
 * (`findOrderBinding`), and that binding's `order` the item and the inputs. The start is then
 * recorded by the one path `archon trigger fire` takes (`fireBinding`), so both write the same
 * receipt for the same file. Unlike a fire, an order refuses an item that is already in work.
 */
import { maskRemoteCredentials } from '@archon/paths/git-remote';
import { projectKeyForCodebase } from '@archon/paths';
import { type ItemRead, type ItemReadSource, readItem } from '@archon/workflows/item-read';
import { itemInWork, itemStandingSchema } from '@archon/workflows/item-standing';
import { ItemStartsMovedError } from '@archon/workflows/resource-start-store';
import { bindingRefusalSchema } from '@archon/workflows/schemas/binding-refusal';
import {
  orderInputs,
  type OrderSubject,
  type ResolvedSubject,
} from '@archon/workflows/schemas/order-entry';
import type { SourceReceiptAcceptance } from '@archon/workflows/schemas/resource-start';
import { LIVE_WORKFLOW_STATUSES } from '@archon/workflows/schemas/workflow-run';
import { shellWord } from '@archon/workflows/shell-word';
import { refusalRetryCommand } from '@archon/workflows/trigger-commands';
import { z } from 'zod';
import { boundItemKey, fireBinding, FireRefusedError } from '../workflows/fire-binding';
import type { WorkflowHost } from '../workflows/host-store';
import { findOrderBinding, orderBindingFix } from '../workflows/order-binding';
import { attentionStartSchema } from './attention-operations';
import { callingRun } from './item-act';
import { inputInvalidRefusalSchema, operationOver, refusalSet } from './operation';
import { operatorDeclarations } from './operator-declarations';
import { notPermittedRefusalSchema } from './run-authorization';
import { targetProjectSchema } from './run-target';
import { readStartBack, startStandingOf, startStandingSchema } from './start-read-back';

export interface ItemOrderDeps {
  /** The one attention queue and item read of the surface (`operatorAttentionQueue`). */
  queue: ItemReadSource;
  itemOrder: {
    host: Pick<WorkflowHost, 'deps' | 'records'>;
    /** What an issue's or pull request's web URL names, as the forge plugins read it. */
    resolveSubject(url: string): Promise<ResolvedSubject | { reason: string }>;
    /** How the surface starts the start it wrote, before the operation reads it back. */
    started(written: readonly SourceReceiptAcceptance[]): Promise<void>;
  };
}

const itemRefSchema = z.object({ projectKey: z.string(), key: z.string() });

export const itemOrderRefusals = refusalSet({
  name: 'ItemOrderRefusal',
  schema: z.discriminatedUnion('code', [
    notPermittedRefusalSchema,
    /** No forge plugin reads the URL as an issue or pull request. */
    z.object({ code: z.literal('url_unresolved'), message: z.string() }),
    /** The repository's binding takes orders for the other kind of subject. */
    z.object({ code: z.literal('wrong_subject'), message: z.string() }),
    /** `inputs` names an input the binding does not accept; `accepts` are those it does. */
    z.object({
      code: z.literal('undeclared_input'),
      message: z.string(),
      accepts: z.array(z.string()),
    }),
    /** The repository, or the checkout its binding starts in, is no registered project. */
    z.object({ code: z.literal('unknown_repository'), message: z.string() }),
    z.object({ code: z.literal('no_order_binding'), message: z.string() }),
    z.object({ code: z.literal('several_order_bindings'), message: z.string() }),
    /**
     * The item is in work. `standing` is null while its first start waits to be prepared, and
     * `receiptId` is the receipt of a start that waits so.
     */
    z.object({
      code: z.literal('item_open'),
      message: z.string(),
      item: itemRefSchema,
      standing: itemStandingSchema.nullable(),
      receiptId: z.string().optional(),
    }),
    /** The binding is found but cannot be fired, such as one with an unknown run-as user. */
    z.object({ code: z.literal('binding_unusable'), message: z.string() }),
    /** The start was written, then refused in preparation or at admission. */
    z.object({
      code: z.literal('refused'),
      message: z.string(),
      receiptId: z.string(),
      reason: z.string(),
      refusal: bindingRefusalSchema.optional(),
    }),
    inputInvalidRefusalSchema,
  ]),
  kinds: {
    not_permitted: 'forbidden',
    url_unresolved: 'invalid',
    wrong_subject: 'invalid',
    undeclared_input: 'invalid',
    unknown_repository: 'unknown',
    no_order_binding: 'conflict',
    several_order_bindings: 'conflict',
    item_open: 'conflict',
    binding_unusable: 'conflict',
    refused: 'conflict',
    input_invalid: 'invalid',
  },
  described: {
    forbidden: 'Only the operator or an admin may order an item',
    unknown: "The URL's repository, or its binding's checkout, is not a registered project",
    conflict:
      'The project has no one usable order binding, the item is already in work, or its start was refused',
    invalid: 'The URL names nothing the binding takes orders for, or an input it does not accept',
  },
});

const { refuse } = itemOrderRefusals;

/** An item in work, as an order is refused for it. */
interface OpenItem {
  read: ItemRead | null;
  /** The receipt of a start on the item that is not yet prepared. */
  waiting: string | undefined;
}

/**
 * The item when it is in work, else null. A start that waits to be prepared may have no item
 * row yet, so those are read across the install, and before the item: that is the order a start
 * moves through, so one that moves on between two reads is seen twice, never missed.
 */
async function openItem(
  source: ItemReadSource,
  projectKey: string,
  key: string
): Promise<OpenItem | null> {
  const held = (await source.store.listAllHeldItemStarts()).find(
    start => start.projectKey === projectKey && start.itemKey === key
  );
  const preparing = (await source.store.listPreparingStarts()).find(
    ({ codebase, itemKey }) =>
      itemKey === key &&
      codebase !== null &&
      projectKeyForCodebase(codebase, codebase.default_cwd) === projectKey
  );
  const read = await readItem(source, projectKey, key);
  const waiting = (held ?? preparing)?.receiptId;
  return waiting !== undefined || (read !== null && itemInWork(read)) ? { read, waiting } : null;
}

/** What the open item is at, with the command that shows it. */
function openItemState({ read, waiting }: OpenItem, project: string, key: string): string {
  const shown = (what: string, command: string) => `${what} (on the CLI: \`archon ${command}\`)`;
  if (waiting !== undefined)
    return shown(
      `the start of receipt ${waiting} waits to be prepared`,
      `trigger inspect ${waiting}`
    );
  const state = read?.standing.state ?? 'open';
  if (read && read.questions.length > 0)
    return shown(`it is ${state}, and attention lists it`, 'workflow attention');
  const live = read?.runs.find(
    run => run.id === read.standing.runId && LIVE_WORKFLOW_STATUSES.includes(run.status)
  );
  if (live) return shown(`run ${live.id} is ${live.status}`, `workflow get ${live.id}`);
  const queued = read?.queued.find(start => start.movesItem);
  if (queued)
    return shown(`start ${queued.requestId} is queued`, `trigger inspect ${queued.requestId}`);
  return shown(
    `it is ${state}`,
    `workflow runs --item ${shellWord(key)} --project ${shellWord(project)}`
  );
}

const operation = operationOver<ItemOrderDeps>();

/** How often an order looks at the item again because another start arrived meanwhile. */
const ORDER_ATTEMPTS = 5;

const itemOrder = operation(operatorDeclarations.itemOrder, {
  input: z.strictObject({
    url: z.string().trim().min(1),
    priority: z.boolean().optional(),
    /** Values for the further inputs the binding accepts with an order. */
    inputs: z.record(z.string(), z.string()).optional(),
  }),
  result: z.object({
    receiptId: z.string(),
    project: targetProjectSchema,
    item: itemRefSchema,
    bindingId: z.string(),
    workflowName: z.string(),
    ...startStandingSchema.shape,
    start: attentionStartSchema,
  }),
  refusals: {
    set: itemOrderRefusals,
    codes: [
      'url_unresolved',
      'wrong_subject',
      'undeclared_input',
      'unknown_repository',
      'no_order_binding',
      'several_order_bindings',
      'item_open',
      'binding_unusable',
      'refused',
    ],
  },
  run: async (deps, input, actor) => {
    const { host, resolveSubject, started } = deps.itemOrder;
    const { store } = host.deps;
    const caller = await callingRun(store, actor);
    const named = await resolveSubject(input.url);
    if ('reason' in named)
      return refuse({
        code: 'url_unresolved',
        message: `'${maskRemoteCredentials(input.url)}' names no issue or pull request: ${named.reason}.`,
      });
    const found = await findOrderBinding(named.repo, host.records.codebases);
    if (!found.ok) return refuse(found.refusal);
    const { binding, project, projectKey } = found;
    const { file, config } = binding;
    const { order } = config;
    if (named.subject.kind !== order.kind)
      return refuse({
        code: 'wrong_subject',
        message: `The URL names ${SUBJECT_NAMES[named.subject.kind]}, and ${file} takes orders for ${SUBJECT_NAMES[order.kind]}.`,
      });
    const made = orderInputs(config, named.subject, input.inputs ?? {});
    if (!made.ok)
      return 'undeclared' in made
        ? refuse({
            code: 'undeclared_input',
            message: `${file} does not accept ${made.undeclared.map(name => `'${name}'`).join(', ')} with an order. It accepts: ${order.accepts.join(', ') || 'no further input'}.`,
            accepts: order.accepts,
          })
        : refuse({ code: 'binding_unusable', message: `${file}: the item's ${made.reason}.` });

    const key = boundItemKey(config, made.inputs);
    for (let attempt = 1; ; attempt += 1) {
      // Counted before the item is read, so a start that lands between the two refuses the write.
      const startsSeen = await store.countItemStartReceipts(key);
      const open = await openItem(deps.queue, projectKey, key);
      if (open !== null)
        return refuse({
          code: 'item_open',
          message: `Item '${key}' in project ${project.name} is already in work: ${openItemState(open, projectKey, key)}. To order it again, end it first with ${operatorDeclarations.itemEnd.name} (on the CLI: \`archon item end --project ${shellWord(projectKey)} --item ${shellWord(key)} --reason <text>\`), then order it.`,
          item: { projectKey, key },
          standing: open.read?.standing ?? null,
          ...(open.waiting === undefined ? {} : { receiptId: open.waiting }),
        });
      let fired: Awaited<ReturnType<typeof fireBinding>>;
      try {
        fired = await fireBinding(host, {
          file,
          config,
          eventInputs: made.inputs,
          priority: input.priority,
          caller,
          startsSeen,
        });
      } catch (error) {
        if (error instanceof ItemStartsMovedError && attempt < ORDER_ATTEMPTS) continue;
        if (!(error instanceof FireRefusedError)) throw error;
        return refuse({
          code: 'binding_unusable',
          message: `${file} cannot be fired: ${error.message} Fix the file or replace it (on the CLI: ${orderBindingFix(binding)}).`,
        });
      }
      const { receiptId, acceptance } = fired;
      await started([acceptance]);
      const read = await readStartBack(store.getStartReceipt, receiptId, acceptance);
      const [start] = read.start.bindings;
      const refused =
        start?.disposition?.status === 'skipped'
          ? { reason: 'its binding skips a start while its slot is taken (overlap: skip)' }
          : read.refused;
      if (refused !== undefined) {
        const again = start?.retryable
          ? `fix the cause, then retry it with ${operatorDeclarations.triggerRetry.name} (on the CLI: \`${refusalRetryCommand({ receipt: receiptId }, start.refusal)}\`)`
          : 'fix the cause, then order it again';
        return refuse({
          code: 'refused',
          // The cause comes last, so nothing is appended to text that may end in its own period.
          message: `The order of item '${key}' was recorded and its start refused. To go on: ${again}. The cause: ${refused.reason}`,
          receiptId,
          ...refused,
        });
      }
      return {
        ok: true,
        result: {
          receiptId,
          project: { id: project.id, name: project.name },
          item: { projectKey, key },
          bindingId: config.binding.bindingId,
          workflowName: config.binding.launch.workflowName,
          ...startStandingOf(read.inspected),
          start: read.start,
        },
      };
    }
  },
});

const SUBJECT_NAMES: Record<OrderSubject['kind'], string> = {
  issue: 'an issue',
  pr: 'a pull request',
};

/** The order operation; an entry on the operator table. */
export const itemOrderOperationEntries = { itemOrder } as const;
