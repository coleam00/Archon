/** Starts that were refused in a time window, as a list of what stopped then shows them. */
import { redactCredentialText } from '@archon/paths/credential-redaction';
import { bindingRefusalText } from './attention-text';
import {
  type BindingRefusal,
  refusalRedelivers,
  withoutSourceText,
} from './schemas/binding-refusal';
import type { RefusedStartStop } from './schemas/stop-facts';
import { shortError } from './short-error';
import { startKey, type IStartRecordStore, type RefusedStartMark } from './store/stop-marks';

/** Why a start was refused, masked and short; a source's own words about its message stay out. */
function refusalError(refusal: BindingRefusal, itemKey: string | null): string {
  const shown =
    itemKey === null && refusalRedelivers(refusal) ? withoutSourceText(refusal) : refusal;
  return shortError(redactCredentialText(bindingRefusalText(shown)));
}

/** Each of `marks` with what was refused and why, from one read; one that does not read stays. */
export async function readRefusedStartStops(
  store: Pick<IStartRecordStore, 'readStartRecords'>,
  marks: readonly RefusedStartMark[]
): Promise<RefusedStartStop[]> {
  if (marks.length === 0) return [];
  const records = new Map(
    (await store.readStartRecords(marks)).map(record => [startKey(record), record])
  );
  return marks.map(mark => {
    const record = records.get(startKey(mark));
    const itemKey = record?.itemKey ?? null;
    return {
      kind: 'refused_start',
      startId: record?.startId ?? null,
      receiptId: mark.receiptId,
      bindingId: mark.bindingId,
      workflow: record?.workflow ?? null,
      item: itemKey,
      at: mark.at,
      error: record?.refusal == null ? null : refusalError(record.refusal, itemKey),
    };
  });
}
