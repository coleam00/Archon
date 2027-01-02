/** How a binding names the item its start is on, from one field of what started it. */
import { z } from 'zod';
import { ITEM_KEY_MAX_LENGTH, itemKeySchema } from './workflow-run';

/**
 * How a binding names the item its start is on: the value of one field of the start's
 * event, after an optional fixed `prefix`. Data only, no expression; the engine gives the
 * key no meaning. What `field` names depends on the rule: an event field for a GitHub binding,
 * an input its `inputMapping` fills for a signed-webhook binding, and a key of the fire's
 * `--inputs` for a fire-only trigger file.
 */
export const itemMappingSchema = z
  .object({ field: z.string().min(1), prefix: z.string().min(1).optional() })
  .strict();
export type ItemMapping = z.infer<typeof itemMappingSchema>;

/**
 * The item key `mapping` makes of the field's value: text as it is, a finite number in
 * decimal. Anything else, a missing or empty value included, is refused with a reason
 * that names the field, so a start never falls through to no item, and `problem` says whether
 * the field held nothing (`missing`) or a value no key is made of (`unusable`).
 */
export function mappedItemKey(
  mapping: ItemMapping,
  value: unknown
): { ok: true; key: string } | { ok: false; reason: string; problem: 'missing' | 'unusable' } {
  const field = `field '${mapping.field}'`;
  if (value === undefined || value === null)
    return { ok: false, problem: 'missing', reason: `${field} is missing` };
  if (value === '') return { ok: false, problem: 'unusable', reason: `${field} is empty` };
  if (typeof value !== 'string' && !(typeof value === 'number' && Number.isFinite(value)))
    return { ok: false, problem: 'unusable', reason: `${field} is not text or a number` };
  const key = `${mapping.prefix ?? ''}${String(value)}`;
  if (!itemKeySchema.safeParse(key).success)
    return {
      ok: false,
      problem: 'unusable',
      reason: `${field} makes an item key longer than ${String(ITEM_KEY_MAX_LENGTH)} characters`,
    };
  return { ok: true, key };
}
