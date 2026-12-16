/**
 * The two trigger repairs an operator runs after reading `trigger inspect` or `workflow get
 * --item`: withdrawing an untouched queued start, and resetting a binding's preparation whose
 * recorded owner the operator confirmed is stopped. Neither is on the operator table yet
 * (#7853), so each writes through its named writer on the command host.
 */
import { releaseQueuedLaunchSource } from '@archon/core/workflows/queued-launch-source';
import type { CliCommandHost } from '../utils/command-host';
import { writeJsonLine } from '../utils/stdout';

export async function recoverTriggerPreparation(
  { writers }: Pick<CliCommandHost, 'writers'>,
  args: string[],
  options: { owner?: string; yes?: boolean }
): Promise<void> {
  if (!args[0] || !args[1] || !options.owner || !options.yes)
    throw new Error(
      'After confirming the exact preparation owner is stopped: archon trigger recover-preparation <receipt-id> <binding-id> --owner <recorded-owner-id> --yes'
    );
  const reset = await writers.resetTriggerPreparation({
    receiptId: args[0],
    bindingId: args[1],
    ownerId: options.owner,
  });
  if (!reset)
    throw new Error('Preparation ownership no longer matches; inspect the receipt again.');
  await writeJsonLine({ recovered: true });
}

export async function withdrawTrigger(
  { writers }: Pick<CliCommandHost, 'writers'>,
  args: string[]
): Promise<void> {
  if (!args[0]) throw new Error('Usage: archon trigger withdraw <queued-request-id>');
  const withdrawn = await writers.withdrawQueuedStart(args[0]);
  if (!withdrawn) throw new Error('Only untouched queued requests can be withdrawn.');
  const { launch } = withdrawn;
  // An unreadable launch names no source to remove; the request no longer holds the queue.
  if (launch === null) {
    await writeJsonLine({ requestId: args[0], withdrawn: true, launch: 'unreadable' });
    return;
  }
  try {
    await releaseQueuedLaunchSource(launch);
  } catch (error) {
    throw new Error(`Request withdrawn, but ${(error as Error).message}`, { cause: error });
  }
  await writeJsonLine({ requestId: args[0], withdrawn: true });
}
