import type { StartReceiptInspection } from '@archon/workflows/resource-start-store';
import {
  formOfSource,
  type ResourceStartBindingIntent,
} from '@archon/workflows/schemas/resource-start';
import type { IWorkflowStore } from '@archon/workflows/store';
import { rebuildAsksSettledStart } from './asks-settled';
import { rebuildLimitUsedUpStart } from './limit-used-up';
import { rebuildRunFailedStart } from './run-failed';
import {
  rebuildRunEndedStart,
  startRevision,
  type OnBinding,
  type RebuiltStart,
} from './run-ended';
import { type RebuildReads } from './rebuild-reads';
import { startFileKey, type StartFiles } from './trigger-files';
import { drainedHosts, type RecordedHostsStore } from './trigger-host';

/** A waiting start's receipt, and its binding as recorded. */
export interface WaitingStart {
  receipt: Pick<
    StartReceiptInspection,
    'sourceActor' | 'sourceInstanceId' | 'itemKey' | 'retries' | 'firedSource'
  >;
  bindingRevision: string | null;
  intent: ResourceStartBindingIntent;
}

export type StartFile =
  /**
   * Run it as it is: with the file that made it, unchanged since (its recorded revision), when
   * it has one; undefined for a start no `on` file made, or whose file is gone on a host this
   * home does not drain (`installHosts`), such as one the operator released.
   */
  | { keep: OnBinding | undefined }
  /**
   * Its own file does not read, two files register it, or it has no file beside a file that
   * names no identity: it waits for the operator.
   */
  | { unknown: Error }
  /** Its file can no longer start it, or is gone. */
  | { refused: Extract<RebuiltStart, { refused: unknown }>['refused'] }
  /** Its file changed, or it recorded no revision of it: rebuild it from this file. */
  | { changed: OnBinding };

/**
 * The trigger file registering a start a run's end, a run's failure or settled asks caused:
 * the file registering its `sourceInstanceId` on its host. `none` when its source is another
 * cause, which no `on` file makes; `removed` when no file registers it; `unknown` when its own
 * file does not read, two files register it, or none does beside a file that does not read
 * and names no identity, which may be its own; `refused` when the file now binds another start.
 */
export function registeredStartFile(
  start: Pick<WaitingStart, 'receipt' | 'intent'>,
  files: StartFiles
):
  | { file: OnBinding }
  | { none: true }
  | { removed: true }
  | { unknown: Error }
  | Extract<StartFile, { refused: unknown }> {
  const { receipt, intent } = start;
  const form = formOfSource(receipt.sourceActor?.source);
  if (form === undefined) return { none: true };
  const entries = files.byStart.get(startFileKey(receipt.sourceInstanceId, intent.hostId)) ?? [];
  const [entry] = entries;
  if (!entry) {
    const [unnamed] = files.unnamed;
    if (!unnamed) return { removed: true };
    return {
      unknown: new Error(
        `no trigger file registers '${receipt.sourceInstanceId}' on host '${intent.hostId}', and ${unnamed.message} may be its file: fix or delete it`,
        { cause: unnamed }
      ),
    };
  }
  if (entries.length > 1)
    return {
      unknown: new Error(
        `${String(entries.length)} trigger files register '${receipt.sourceInstanceId}' on host '${intent.hostId}'`
      ),
    };
  if ('unreadable' in entry) return { unknown: entry.unreadable };
  const file = entry.binding;
  if (!file || file.kind !== form || file.binding.bindingId !== intent.bindingId)
    return {
      refused: {
        reason: 'launch_preparation_failed',
        detail: `the trigger file of '${receipt.sourceInstanceId}' now binds another start`,
      },
    };
  return { file };
}

/** The refusal of a start a run caused whose trigger file was removed. */
function removedFile(
  start: Pick<WaitingStart, 'receipt' | 'intent'>
): Extract<StartFile, { refused: unknown }> {
  return {
    refused: {
      reason: 'launch_preparation_failed',
      detail: `no trigger file registers '${start.receipt.sourceInstanceId}' on host '${start.intent.hostId}' any more: the binding was removed`,
    },
  };
}

/**
 * The trigger file a retry of a start a run caused may start from: the file registering it,
 * unchanged since the start was recorded (its revision). A removed, changed or rebound file
 * refuses it, since a retry starts only the binding as it was refused; `unknown` when its file
 * does not read or two files register it. One rule for the retry when it is asked for
 * (`retryRefusedStart`) and while it waits (`startFile`). A removed file refuses it on any
 * host: a retry is recorded only after its file was found in this home.
 */
export function retryStartFile(
  start: Pick<WaitingStart, 'receipt' | 'intent' | 'bindingRevision'>,
  files: StartFiles
): { file: OnBinding } | Extract<StartFile, { unknown: unknown } | { refused: unknown }> {
  const found = registeredStartFile(start, files);
  // `none` is not reached: only a start a run caused is retried from its file.
  if ('none' in found || 'removed' in found) return removedFile(start);
  if (!('file' in found)) return found;
  if (startRevision(found.file) !== start.bindingRevision)
    return {
      refused: {
        reason: 'launch_preparation_failed',
        detail: `${found.file.file} changed since the start was refused`,
      },
    };
  return found;
}

/**
 * Whether a waiting start a run's end, a run's failure or settled asks caused still matches
 * its trigger file (`registeredStartFile`). One comparison decides it, the file's revision
 * (`startRevision`, over `binding` and `on`) against the start's recorded one; a revision
 * recorded before it covered `on`, or none, differs, so such a start is rebuilt once. A file
 * of another source never affects the answer, unless it names no identity (`unnamed`). A
 * start whose file is gone is refused when its host is one this home drains (`drainedHosts`,
 * read only then: this home's hosts, which keep every host its files have named after
 * the last file naming it is gone, not the host being drained), since its binding was
 * removed; on any other host it is kept as it is, since this home cannot tell a removed file
 * from one it never had. Other sources' starts keep the binding their receipt froze. A retry
 * (`retries`) of a start a run caused is never rebuilt and never runs without its file:
 * `retryStartFile` decides it.
 */
export async function startFile(
  start: WaitingStart,
  files: StartFiles,
  store: RecordedHostsStore
): Promise<StartFile> {
  if (
    start.receipt.retries !== null &&
    formOfSource(start.receipt.sourceActor?.source) !== undefined
  ) {
    const found = retryStartFile(start, files);
    return 'file' in found ? { keep: found.file } : found;
  }
  const found = registeredStartFile(start, files);
  if ('none' in found) return { keep: undefined };
  if ('removed' in found)
    return (await drainedHosts(store)).has(start.intent.hostId)
      ? removedFile(start)
      : { keep: undefined };
  if (!('file' in found)) return found;
  return startRevision(found.file) === start.bindingRevision
    ? { keep: found.file }
    : { changed: found.file };
}

/**
 * What a queued request's binding says of it now: `kept`, its trigger file still makes it as
 * recorded (`startFile`), or it has no binding to check; `changed`, that file does not; or
 * `damaged`, the binding does not read, so its file cannot be checked.
 */
export type QueuedBinding = 'kept' | 'changed' | 'damaged';

export async function queuedBinding(
  store: RecordedHostsStore & Pick<IWorkflowStore, 'getStartReceipt'>,
  { receiptId, bindingId }: { receiptId: string; bindingId: string },
  files: () => Promise<StartFiles>
): Promise<QueuedBinding> {
  const receipt = await store.getStartReceipt(receiptId);
  if (receipt?.damagedBindings.some(on => on.bindingId === bindingId)) return 'damaged';
  const binding = receipt?.bindings.find(on => on.bindingId === bindingId);
  if (!receipt || !binding?.intent) return 'kept';
  const { bindingRevision, intent } = binding;
  const file = await startFile({ receipt, bindingRevision, intent }, await files(), store);
  return 'keep' in file ? 'kept' : 'changed';
}

/** A waiting start as its changed file builds it now, through the matcher's own pieces. */
export function rebuildStart(
  file: OnBinding,
  start: WaitingStart,
  reads: RebuildReads
): Promise<RebuiltStart> {
  switch (file.kind) {
    case 'runEnded':
      return rebuildRunEndedStart(file, start.receipt, start.intent, reads);
    case 'runFailed':
      return rebuildRunFailedStart(file, start.receipt, start.intent, reads);
    case 'asksSettled':
      return rebuildAsksSettledStart(file, start.receipt, start.intent, reads);
    case 'limitUsedUp':
      return rebuildLimitUsedUpStart(file, start.receipt, start.intent, reads);
  }
}
