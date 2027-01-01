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
import { storageKeyToRecord } from '@archon/paths';
import { type ItemReadSource, readItem } from '@archon/workflows/item-read';
import { itemInWork, itemStandingSchema } from '@archon/workflows/item-standing';
import { bindingRefusalSchema } from '@archon/workflows/schemas/binding-refusal';
import {
  orderInputs,
  type OrderSubject,
  type ResolvedSubject,
} from '@archon/workflows/schemas/order-entry';
import {
  ItemStartsMovedError,
  startStandingSchema,
} from '@archon/workflows/schemas/start-acceptance';
import { startIdSchema } from '@archon/workflows/schemas/start-id';
import type { SourceReceiptAcceptance } from '@archon/workflows/schemas/resource-start';
import { refusalRetryCommand } from '@archon/workflows/start-commands';
import { z } from 'zod';
import type { Codebase } from '../schemas/codebase';
import {
  type BindingFire,
  boundItemKey,
  fireBinding,
  FireRefusedError,
} from '../workflows/fire-binding';
import type { WorkflowHost } from '../workflows/host-store';
import { findOrderBinding, orderBindingFix } from '../workflows/order-binding';
import type { RefusedStart } from '../workflows/start-state';
import type { OrderBinding } from '../workflows/trigger-files';
import { type AttentionStart, attentionStartSchema } from './attention-operations';
import { callingRun } from './item-act';
import { itemOpenMessage, type OpenItem } from './item-open-refusal';
import { inputInvalidRefusalSchema, operationOver, refusalSet } from './operation';
import { operatorDeclarations } from './operator-declarations';
import { notPermittedRefusalSchema, notPermittedRefusals } from './run-authorization';
import { targetProjectSchema } from './run-target';
import {
  answerStart,
  startStandingOf,
  notBegunRefusalSchemas,
  startRefusedRefusals,
  notBegunRefusals,
} from './start-read-back';
import type { StartRetrierDeps } from './start-retrier';

export interface ItemOrderDeps extends StartRetrierDeps {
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
    z.object({ code: z.literal('url_unresolved'), message: z.string() }),
    z.object({ code: z.literal('wrong_subject'), message: z.string() }),
    z.object({
      code: z.literal('undeclared_input'),
      message: z.string(),
      accepts: z.array(z.string()),
    }),
    z.object({ code: z.literal('unknown_repository'), message: z.string() }),
    z.object({ code: z.literal('no_order_binding'), message: z.string() }),
    z.object({ code: z.literal('several_order_bindings'), message: z.string() }),
    /** `standing` is null only when the waiting start's item has no record yet (`openItem`). */
    z.object({
      code: z.literal('item_open'),
      message: z.string(),
      item: itemRefSchema,
      standing: itemStandingSchema.nullable(),
      startId: startIdSchema.optional(),
      receiptId: z.string().optional(),
    }),
    z.object({ code: z.literal('binding_unusable'), message: z.string() }),
    z.object({
      code: z.literal('refused'),
      message: z.string(),
      startId: startIdSchema,
      receiptId: z.string(),
      reason: z.string(),
      refusal: bindingRefusalSchema.optional(),
    }),
    ...notBegunRefusalSchemas,
    inputInvalidRefusalSchema,
  ]),
  byCode: {
    ...notPermittedRefusals,
    url_unresolved: {
      kind: 'invalid',
      meaning:
        'The URL could not be read as an issue or a pull request. The message gives the reason.',
    },
    wrong_subject: {
      kind: 'invalid',
      meaning:
        "The repository's binding takes orders for issues or for pull requests, and the URL names the other kind.",
    },
    undeclared_input: {
      kind: 'invalid',
      meaning: 'inputs names an input the binding does not accept. accepts lists those it does.',
    },
    unknown_repository: {
      kind: 'unknown',
      meaning:
        "The URL's repository, or the checkout its binding starts in, is not a registered project. Register it first.",
    },
    no_order_binding: {
      kind: 'conflict',
      meaning:
        'No registered binding takes orders for the repository. The message says how to register one.',
    },
    several_order_bindings: {
      kind: 'conflict',
      meaning:
        'Several registered bindings take orders for the repository, so which one is meant is not known. Keep only one.',
    },
    item_open: {
      kind: 'conflict',
      meaning:
        'The item is already in work. standing says where it stands, and startId and receiptId name a start on it that still waits to be prepared. The message says what frees the item.',
    },
    binding_unusable: {
      kind: 'conflict',
      meaning:
        "The repository's binding was found, but it cannot start the item. The message says what to fix.",
    },
    ...startRefusedRefusals,
    ...notBegunRefusals,
  },
});

const { refuse } = itemOrderRefusals;

type AnyRefusal = z.infer<typeof itemOrderRefusals.schema>;
/** A refusal the order's own steps make; the table makes the other two before `run`. */
type Refusal = Exclude<AnyRefusal, { code: 'input_invalid' | 'not_permitted' }>;
type Refused = { ok: false; refusal: Refusal };

/**
 * The item when it is in work, else null. A start that waits to be prepared has no item row
 * when its checkout gave no project as it was accepted, or an older Archon accepted it, so
 * those are read by its key, and before the item: that is the order a start
 * moves through, so one that moves on between two reads is seen twice, never missed.
 */
async function openItem(
  source: ItemReadSource,
  projectKey: string,
  key: string
): Promise<OpenItem | null> {
  const held = (await source.store.listAllHeldItemStarts(key)).find(
    start => start.projectKey === projectKey
  );
  const preparing = (await source.store.listPreparingStarts(key)).find(
    ({ codebase }) => codebase !== null && storageKeyToRecord(codebase) === projectKey
  );
  const read = await readItem(source, projectKey, key);
  const waiting = held ?? preparing;
  return waiting !== undefined || (read !== null && itemInWork(read)) ? { read, waiting } : null;
}

/** What an order starts: the binding that takes it, its project, and the item and inputs it makes. */
interface Order {
  binding: OrderBinding;
  project: Pick<Codebase, 'id' | 'name'>;
  item: z.infer<typeof itemRefSchema>;
  inputs: Record<string, string>;
}

const SUBJECT_NAMES: Record<OrderSubject['kind'], string> = {
  issue: 'an issue',
  pr: 'a pull request',
};

/** The order the URL and the operator's inputs make, or why they make none. Writes nothing. */
async function resolveOrder(
  { host, resolveSubject }: ItemOrderDeps['itemOrder'],
  input: { url: string; inputs?: Record<string, string> | undefined }
): Promise<{ ok: true; order: Order } | Refused> {
  const refused = (refusal: Refusal): Refused => ({ ok: false, refusal });
  const named = await resolveSubject(input.url);
  if ('reason' in named)
    return refused({
      code: 'url_unresolved',
      message: `'${maskRemoteCredentials(input.url)}' names no issue or pull request: ${named.reason}.`,
    });
  const found = await findOrderBinding(named.repo, host.records.codebases);
  if (!found.ok) return found;
  const { binding, project, projectKey } = found;
  const { file, config } = binding;
  const { kind, accepts } = config.order;
  if (named.subject.kind !== kind)
    return refused({
      code: 'wrong_subject',
      message: `The URL names ${SUBJECT_NAMES[named.subject.kind]}, and ${file} takes orders for ${SUBJECT_NAMES[kind]}.`,
    });
  const made = orderInputs(config, named.subject, input.inputs ?? {});
  if (made.ok) {
    const item = { projectKey, key: boundItemKey(config, made.inputs) };
    return { ok: true, order: { binding, project, item, inputs: made.inputs } };
  }
  if ('undeclared' in made)
    return refused({
      code: 'undeclared_input',
      message: `${file} does not accept ${made.undeclared.map(name => `'${name}'`).join(', ')} with an order. It accepts: ${accepts.join(', ') || 'no further input'}.`,
      accepts,
    });
  return refused({ code: 'binding_unusable', message: `${file}: the item's ${made.reason}.` });
}

/** The refusal of an order for an item that is in work. */
function itemOpenRefusal({ binding, item, project }: Order, open: OpenItem): Refusal {
  const { cwd } = binding.config.binding.launch;
  return {
    code: 'item_open',
    message: itemOpenMessage({ item, project, cwd }, open),
    item,
    standing: open.read?.standing ?? null,
    ...(open.waiting === undefined
      ? {}
      : { startId: open.waiting.startId, receiptId: open.waiting.receiptId }),
  };
}

/** How often an order looks at the item again because another start arrived meanwhile. */
const ORDER_ATTEMPTS = 5;

/**
 * Fire the order's binding unless its item is in work. The item's starts are counted before it
 * is read and again as the start is written, so one that arrives in between has the item read
 * again rather than started twice.
 */
async function recordOrder(
  { itemOrder: { host }, queue }: ItemOrderDeps,
  order: Order,
  fire: Pick<BindingFire, 'priority' | 'caller'>
): Promise<({ ok: true } & Awaited<ReturnType<typeof fireBinding>>) | Refused> {
  const { binding, item, inputs } = order;
  for (let attempt = 1; ; attempt += 1) {
    const startsSeen = await host.deps.store.countItemStartReceipts(item.key);
    const open = await openItem(queue, item.projectKey, item.key);
    if (open !== null) return { ok: false, refusal: itemOpenRefusal(order, open) };
    try {
      const fired = await fireBinding(host, {
        ...binding,
        ...fire,
        eventInputs: inputs,
        startsSeen,
      });
      return { ok: true, ...fired };
    } catch (error) {
      if (error instanceof ItemStartsMovedError && attempt < ORDER_ATTEMPTS) continue;
      if (!(error instanceof FireRefusedError)) throw error;
      const message = `${binding.file} cannot be fired: ${error.problem} Fix the file or replace it (on the CLI: ${orderBindingFix(binding)}).`;
      return { ok: false, refusal: { code: 'binding_unusable', message } };
    }
  }
}

/** Why a recorded order starts nothing, when preparation or admission refused or skipped it. */
function refusalOfOrder(
  key: string,
  receiptId: string,
  {
    startId,
    start: { bindings },
    refused,
  }: { startId: string | null; start: AttentionStart; refused?: RefusedStart }
): Refusal | undefined {
  const [start] = bindings;
  const cause =
    start?.disposition?.status === 'skipped'
      ? { reason: 'its binding skips a start while its slot is taken (overlap: skip)' }
      : refused;
  if (cause === undefined) return undefined;
  const again = start?.retryable
    ? `retry it with ${operatorDeclarations.startRetry.name} (on the CLI: \`${refusalRetryCommand({ startId, receiptId }, start.refusal)}\`)`
    : 'order it again';
  return {
    code: 'refused',
    // The cause comes last, so nothing is appended to text that may end in its own period.
    message: `The order of item '${key}' was recorded and its start refused. Fix the cause, then ${again}. The cause: ${cause.reason}`,
    startId,
    receiptId,
    ...cause,
  };
}

const operation = operationOver<ItemOrderDeps>();

const itemOrder = operation(operatorDeclarations.itemOrder, {
  input: z.strictObject({
    url: z
      .string()
      .trim()
      .min(1)
      .describe("The issue's or pull request's web URL; it names the project and the item"),
    priority: z.boolean().optional().describe('Give the item priority with the order'),
    inputs: z
      .record(z.string(), z.string())
      .optional()
      .describe('Values for the further inputs the order binding accepts, by name'),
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
      'start_unreadable',
      'start_not_prepared',
    ],
  },
  run: async (deps, input, actor) => {
    const { host, started } = deps.itemOrder;
    const caller = await callingRun(host.deps.store, actor);
    const resolved = await resolveOrder(deps.itemOrder, input);
    if (!resolved.ok) return refuse(resolved.refusal);
    const { order } = resolved;
    const recorded = await recordOrder(deps, order, {
      priority: input.priority,
      caller: caller && { kind: 'run', ...caller },
    });
    if (!recorded.ok) return refuse(recorded.refusal);
    const { receiptId, acceptance } = recorded;
    await started([acceptance]);
    const read = await answerStart(deps, host.deps.store, receiptId, acceptance);
    if ('notBegun' in read) return refuse(read.notBegun);
    const refusal = refusalOfOrder(order.item.key, receiptId, read);
    if (refusal !== undefined) return refuse(refusal);
    const { binding } = order.binding.config;
    return {
      ok: true,
      result: {
        receiptId,
        project: { id: order.project.id, name: order.project.name },
        item: order.item,
        bindingId: binding.bindingId,
        workflowName: binding.launch.workflowName,
        ...startStandingOf(read.inspected),
        start: read.start,
      },
    };
  },
});

/** The order operation; an entry on the operator table, joined through `itemOperationEntries`. */
export const itemOrderEntries = { itemOrder } as const;
