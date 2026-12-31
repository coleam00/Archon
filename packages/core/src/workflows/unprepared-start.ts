/**
 * How a start whose preparation a fault stopped goes back to pending: with the reason stored on
 * its binding (`preparation_error`), so the command that made it, `start inspect` and
 * attention all read the same one. A later try that gets past the fault clears it. A preparation
 * that refuses its start stores the refusal instead and never comes here.
 */
import { createLogger } from '@archon/paths';
import { engineChangedSinceLoad } from '@archon/paths/engine-fingerprint';
import type {
  IResourceStartStore,
  StartBindingInspection,
} from '@archon/workflows/resource-start-store';
import { storedFault } from './host-drain-record';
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
  fault: unknown
): Promise<boolean> {
  try {
    return await store.resetStartBindingPreparation({ ...identity, problem: storedFault(fault) });
  } catch (error) {
    throw new UnrecordedFaultError(UNSTORED, fault, error);
  }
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

/** Why a start waits for a process on the installed engine: this one's was replaced, and `failure`. */
function forInstalledEngine(failure: string, cause: unknown): Error {
  return new Error(
    `Left pending for a process on the installed engine: this process's engine changed since it started, and preparation failed here: ${failure}`,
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
 * admitted, so the start is neither lost nor run twice. `failure` is the stage it failed at,
 * or why its trigger file refuses it. This process does not try it again (`leftByThisProcess`).
 * A start this preparation no longer owns rethrows the original error.
 */
export async function leaveForInstalledEngine(
  store: PutBackStore,
  identity: BindingIdentity,
  failure: string,
  error: unknown = new Error(failure)
): Promise<never> {
  const reason = forInstalledEngine(failure, error);
  if (!(await putBackUnprepared(store, identity, reason))) throw error;
  left.set(startKey(identity), storedFault(reason));
  log.warn(
    { receiptId: identity.receiptId, bindingId: identity.bindingId, failure },
    'resource_start.left_for_installed_engine'
  );
  throw reason;
}
