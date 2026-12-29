/**
 * How a start whose preparation a fault stopped goes back to pending: with the reason stored on
 * its binding (`preparation_error`), so the command that made it, `trigger inspect` and
 * attention all read the same one. A later try that gets past the fault clears it. A preparation
 * that refuses its start stores the refusal instead and never comes here.
 */
import { createLogger } from '@archon/paths';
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
export async function putBackUnprepared(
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

/**
 * A preparation that failed in a process whose engine is no longer the installed one is put back
 * instead of being rejected: the failure may be this process's old code reading definitions
 * written for the new engine, so a process on the installed engine prepares it. Nothing was
 * admitted, so the start is neither lost nor run twice. `failure` is the stage it failed at. A
 * start this preparation no longer owns rethrows the original error.
 */
export async function leaveForInstalledEngine(
  store: PutBackStore,
  identity: BindingIdentity,
  failure: string,
  error: unknown
): Promise<never> {
  const left = new Error(
    `Left pending for a process on the installed engine: this process's engine changed since it started, and preparation ${failure}.`,
    { cause: error }
  );
  if (!(await putBackUnprepared(store, identity, left))) throw error;
  log.warn(
    { receiptId: identity.receiptId, bindingId: identity.bindingId, failure },
    'resource_start.left_for_installed_engine'
  );
  throw left;
}
