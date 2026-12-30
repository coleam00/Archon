/** The starts a receipt recorded, as a command or a text names each (`StartName`). */
import { createLogger } from '@archon/paths';
import type { StartReceiptInspection } from './resource-start-store';
import type { SourceReceiptAcceptance } from './schemas/resource-start';
import type { IWorkflowStore } from './store';

let cachedLog: ReturnType<typeof createLogger> | undefined;
const getLog = (): ReturnType<typeof createLogger> =>
  (cachedLog ??= createLogger('workflow.recorded-starts'));

export interface RecordedStart {
  /** Null for a start an older binary recorded without one, and when the receipt was not read. */
  startId: string | null;
  receiptId: string;
  bindingId: string;
}

/** The start binding `bindingId` made, `receipt` being receipt `receiptId` as read. */
export function recordedStart(
  receipt: Pick<StartReceiptInspection, 'bindings' | 'damagedBindings'> | null,
  receiptId: string,
  bindingId: string
): RecordedStart {
  const made = [...(receipt?.bindings ?? []), ...(receipt?.damagedBindings ?? [])];
  const startId = made.find(binding => binding.bindingId === bindingId)?.startId ?? null;
  return { startId, receiptId, bindingId };
}

/**
 * The starts `accepted` recorded, refused ones included. It serves texts that must go out whatever
 * the store does, so a read that fails is logged and leaves each start named by its receipt.
 */
export async function readRecordedStarts(
  store: Pick<IWorkflowStore, 'getStartReceipt'>,
  { receipt: { id }, bindings, evaluatedBindings = [] }: SourceReceiptAcceptance
): Promise<RecordedStart[]> {
  const made = [...bindings, ...evaluatedBindings.filter(({ status }) => status === 'rejected')];
  let receipt: StartReceiptInspection | null = null;
  try {
    receipt = await store.getStartReceipt(id);
  } catch (error) {
    getLog().warn({ err: error as Error, receiptId: id }, 'recorded_starts_unreadable');
  }
  return made.map(({ bindingId }) => recordedStart(receipt, id, bindingId));
}
