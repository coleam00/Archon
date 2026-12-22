/**
 * `order` of a fire-only binding: an operator orders an issue or pull request through it by the
 * subject's URL alone (`archon item order`). The pack declares it in `.pack/pack.yaml` and
 * `archon pack bindings` copies it into the trigger file, so both read this one schema.
 *
 * It describes the fire's inputs, never the start beside them: the key `item` makes fills the
 * input the binding's own `item` reads, so a fire by hand with the same inputs is on the same
 * item and starts the same run.
 */
import { z } from 'zod';
import { type ItemMapping, itemMappingSchema, mappedItemKey } from './item-mapping';

const orderSubjectKindSchema = z.enum(['issue', 'pr']);

/** The issue or pull request an operator orders, as its forge reads the URL. */
export interface OrderSubject {
  kind: z.infer<typeof orderSubjectKindSchema>;
  number: number;
  url: string;
}

/** A subject with the repository it is in: what a forge plugin reads an operator's URL as. */
export interface ResolvedSubject {
  repo: { host: string; path: string };
  subject: OrderSubject;
}

const orderSubjectFieldSchema = z.enum(['subject.kind', 'subject.number', 'subject.url']);

/** What each field reads, as text: the form a fire's `--input` gives a value in. */
const SUBJECT_FIELDS: Record<
  z.infer<typeof orderSubjectFieldSchema>,
  (subject: OrderSubject) => string
> = {
  'subject.kind': subject => subject.kind,
  'subject.number': subject => String(subject.number),
  'subject.url': subject => subject.url,
};

export const orderEntrySchema = z
  .object({
    /** The kind of subject the binding takes orders for. */
    kind: orderSubjectKindSchema,
    /** How the subject names the item. */
    item: itemMappingSchema.extend({ field: orderSubjectFieldSchema }),
    /** The start's inputs read from the subject. */
    inputs: z
      .record(z.string().min(1), z.object({ event: orderSubjectFieldSchema }).strict())
      .default({}),
    /** The further inputs an operator may give with the order. */
    accepts: z.array(z.string().min(1)).default([]),
  })
  .strict();
export type OrderEntry = z.infer<typeof orderEntrySchema>;

/** The rules `order` has with the binding around it, for the pack's and the trigger file's schema. */
export function refineOrder(
  binding: { order?: OrderEntry | undefined; item?: ItemMapping | undefined },
  context: z.RefinementCtx
): void {
  const { order, item } = binding;
  if (order === undefined) return;
  const refuse = (message: string) =>
    context.addIssue({ code: 'custom', message, path: ['order'] });
  if (item === undefined) {
    refuse("order needs the binding's item, which names the input the ordered item's key fills");
    return;
  }
  if (item.prefix !== undefined)
    refuse("order makes the whole item key, so the binding's item takes no prefix");
  const names = [item.field, ...Object.keys(order.inputs), ...order.accepts];
  const repeated = [...new Set(names.filter((name, index) => names.indexOf(name) !== index))];
  if (repeated.length > 0)
    refuse(
      `order fills or accepts input ${repeated.map(name => `'${name}'`).join(', ')} more than once`
    );
}

/**
 * The inputs a fire of `binding` takes to order `subject`, with the operator's `extras`; or the
 * extras the binding does not accept (`undeclared`), or why the subject names no item.
 */
export function orderInputs(
  { order, item }: { order: OrderEntry; item: ItemMapping },
  subject: OrderSubject,
  extras: Readonly<Record<string, string>>
):
  | { ok: true; inputs: Record<string, string> }
  | { ok: false; undeclared: string[] }
  | { ok: false; reason: string } {
  const undeclared = Object.keys(extras).filter(name => !order.accepts.includes(name));
  if (undeclared.length > 0) return { ok: false, undeclared };
  const mapped = mappedItemKey(order.item, SUBJECT_FIELDS[order.item.field](subject));
  if (!mapped.ok) return mapped;
  const fromSubject = Object.entries(order.inputs).map(
    ([name, { event }]) => [name, SUBJECT_FIELDS[event](subject)] as const
  );
  return {
    ok: true,
    inputs: { ...extras, [item.field]: mapped.key, ...Object.fromEntries(fromSubject) },
  };
}
