/** The id receipt `receiptId` recorded for its one start, which every command and text names it by. */
export function startIdOf(
  { rows }: { rows: <T>(sql: string) => T[] },
  receiptId: string | undefined
): string {
  const [start, ...others] = rows<{ start_id: string }>(
    `SELECT start_id FROM remote_agent_start_receipt_bindings WHERE receipt_id = '${receiptId ?? ''}'`
  );
  if (start === undefined || others.length > 0)
    throw new Error(
      `Receipt ${receiptId ?? '(none)'} has ${start ? 'several starts' : 'no start'}`
    );
  return start.start_id;
}
