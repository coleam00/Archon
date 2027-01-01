/**
 * The bindings of start receipts as the reads of waiting, preparing and refused starts take
 * them, whole or for one item key. A start names its item by its binding's own key, else by its
 * receipt's: two tables, so no index serves `COALESCE(b.item_key, r.item_key) = key`.
 */
const BINDINGS = 'remote_agent_start_receipt_bindings';
const RECEIPTS = 'remote_agent_start_receipts';

/**
 * `FROM` text up to and including `WHERE`, for a condition to follow: each binding as `b` with
 * its receipt as `r`. With `itemKey`, only the bindings that name it, found through the index on
 * each table's key. They come first in a CROSS JOIN, which SQLite never reorders, so a read costs
 * what the key's starts cost and not what its status does across the install.
 */
export function startBindingsFrom(params: unknown[], itemKey: string | undefined): string {
  if (itemKey === undefined)
    return `FROM ${BINDINGS} b
       JOIN ${RECEIPTS} r ON r.id = b.receipt_id
      WHERE`;
  const key = `$${String(params.push(itemKey))}`;
  return `FROM (SELECT own.receipt_id, own.binding_id FROM ${BINDINGS} own WHERE own.item_key = ${key}
             UNION
             SELECT unkeyed.receipt_id, unkeyed.binding_id
               FROM ${RECEIPTS} named CROSS JOIN ${BINDINGS} unkeyed
              WHERE named.item_key = ${key} AND unkeyed.receipt_id = named.id
                AND unkeyed.item_key IS NULL) k
       CROSS JOIN ${BINDINGS} b
       CROSS JOIN ${RECEIPTS} r
      WHERE b.receipt_id = k.receipt_id AND b.binding_id = k.binding_id AND r.id = b.receipt_id
        AND`;
}
