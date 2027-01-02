/**
 * How a start whose preparation a fault stopped goes back to pending: with the reason stored on
 * its binding (`preparation_error`), so the command that made it, `start inspect` and
 * attention all read the same one. A later try that gets past the fault clears it. One whose
 * preparation failed in a way that may pass has the time of its next try stored too
 * (`putBackForRetry`). A preparation that refuses its start stores the refusal instead and never
 * comes here.
 */
import { createLogger } from '@archon/paths';
import { engineChangedSinceLoad } from '@archon/paths/engine-fingerprint';
import type {
  IResourceStartStore,
  StartBindingInspection,
} from '@archon/workflows/resource-start-store';
import type { PreparationRetry, RetryingStart } from '@archon/workflows/schemas/preparation-retry';
import type { ResourceStartBindingIntent } from '@archon/workflows/schemas/resource-start';
import { storedFault } from './host-drain-record';
import { preparationFailureText } from './preparation-refusal';
import { UnrecordedFaultError } from './resource-start-drain-error';

const log = createLogger('resource-start-host');

/** A binding's start and the claim that prepares it. */
export interface BindingIdentity {
  receiptId: string;
  bindingId: string;
  ownerId: string;
}

const UNSTORED = 'A start was not prepared, and storing why failed too.';

type PutBackStore = Pick<IResourceStartStore, 'resetStartBindingPreparation'>;

/**
 * Put the claimed start back to pending with `fault` as its reason. False when this owner no
 * longer prepares it: whoever does now says how it goes. Only the fault's own message is stored:
 * a `cause` can hold what a plugin printed.
 */
async function putBackUnprepared(
  store: PutBackStore,
  identity: BindingIdentity,
  fault: unknown,
  retry?: PreparationRetry
): Promise<boolean> {
  try {
    return await store.resetStartBindingPreparation({
      ...identity,
      problem: storedFault(fault),
      ...(retry === undefined ? {} : { retry }),
    });
  } catch (error) {
    throw new UnrecordedFaultError(UNSTORED, fault, error);
  }
}

/** A start put back to be prepared again by itself, at `start.retry.at`. */
export interface RetryingPreparation {
  status: 'retrying';
  start: RetryingStart;
}

/**
 * Put back a start whose preparation failed with `error` and may pass later (`mayPassOnRetry`),
 * to be prepared again at `retry.at` by whichever pass of its host comes then. A start this
 * preparation no longer owns, such as one that was admitted after all, rethrows the original
 * error.
 */
export async function putBackForRetry(
  store: PutBackStore,
  identity: BindingIdentity,
  { startId, intent }: { startId: string | null; intent: ResourceStartBindingIntent },
  error: unknown,
  retry: PreparationRetry
): Promise<RetryingPreparation> {
  if (!(await putBackUnprepared(store, identity, error, retry))) throw error;
  const { receiptId, bindingId } = identity;
  const problem = storedFault(error);
  log.info({ receiptId, bindingId, ...retry, reason: problem }, 'resource_start.preparation_retry');
  const { hostId, launch } = intent;
  const workflow = launch.workflowName;
  return {
    status: 'retrying',
    start: { startId, receiptId, bindingId, hostId, workflow, problem, retry },
  };
}

/**
 * Store `fault` on a start it kept from being claimed. A start that holds this reason already is
 * left alone, so a server that tries again every few seconds writes once; one another process
 * claimed meanwhile is that process's.
 */
export async function recordUnclaimed(
  store: PutBackStore & Pick<IResourceStartStore, 'claimStartBindingPreparation'>,
  binding: Pick<StartBindingInspection, 'error'>,
  identity: BindingIdentity,
  fault: unknown
): Promise<void> {
  if (binding.error === storedFault(fault)) return;
  try {
    await store.claimStartBindingPreparation(identity);
  } catch (error) {
    throw new UnrecordedFaultError(UNSTORED, fault, error);
  }
  await putBackUnprepared(store, identity, fault);
}

/**
 * Why a start waits for a process on the installed engine: this one's was replaced, and what
 * failed (`failure`). Every reader shows this one text, in a later process too, so it names no
 * "this server". `failure` comes last, since the stored text is cut from its end.
 */
function forInstalledEngine(failure: string, cause: unknown): Error {
  return new Error(
    `Left pending for a process on the installed engine: the process that tried it runs an older version, loaded before an update. Restart \`archon serve\` to have it tried again on the installed version, unless another process on that version takes it first. What failed: ${failure}`,
    { cause }
  );
}

/**
 * Put a start back whose trigger file could not be followed, and throw why. On a replaced engine
 * the reason names the installed one, since a file written for it may not read here. The start is
 * still tried on every pass, so a file the operator repairs starts here.
 */
export async function putBackFault(
  store: PutBackStore,
  identity: BindingIdentity,
  error: unknown
): Promise<never> {
  const fault = engineChangedSinceLoad() ? forInstalledEngine(storedFault(error), error) : error;
  await putBackUnprepared(store, identity, fault);
  throw fault;
}

/**
 * The starts this process left for the installed engine, with the reason it stored on each.
 * Kept in memory and not read from the stored reason: another replaced process may have left a
 * start that this one, on different code, can prepare.
 */
const left = new Map<string, string>();

const startKey = ({ receiptId, bindingId }: Pick<BindingIdentity, 'receiptId' | 'bindingId'>) =>
  `${receiptId}\n${bindingId}`;

/**
 * Whether this process already failed to prepare `binding` on its replaced engine, so trying
 * again would only fail and write the same reason. A start that no longer holds that reason was
 * prepared or started again since, and is tried.
 */
export function leftByThisProcess(
  binding: Pick<StartBindingInspection, 'error'> & Pick<BindingIdentity, 'receiptId' | 'bindingId'>
): boolean {
  const reason = left.get(startKey(binding));
  return reason !== undefined && binding.error === reason && engineChangedSinceLoad();
}

/**
 * A preparation that failed in a process whose engine is no longer the installed one is put back
 * instead of being rejected: the failure may be this process's old code reading definitions
 * written for the new engine, so a process on the installed engine prepares it. Nothing was
 * admitted, so the start is neither lost nor run twice. The reason names what failed, masked where
 * it is stored and logged (`storedFault`). This process does not try it again
 * (`leftByThisProcess`).
 * A start this preparation no longer owns rethrows the original error.
 */
export async function leaveForInstalledEngine(
  store: PutBackStore,
  identity: BindingIdentity,
  error: unknown
): Promise<never> {
  const reason = forInstalledEngine(preparationFailureText(error), error);
  if (!(await putBackUnprepared(store, identity, reason))) throw error;
  const stored = storedFault(reason);
  left.set(startKey(identity), stored);
  log.warn(
    { receiptId: identity.receiptId, bindingId: identity.bindingId, reason: stored },
    'resource_start.left_for_installed_engine'
  );
  throw reason;
}
