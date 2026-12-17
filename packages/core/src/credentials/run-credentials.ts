/**
 * The workflow engine's credential ports on a database store (`WorkflowDeps.selectRunCredential`
 * and `deliverRunCredentials`): selection by the run's project through `selectCredential`,
 * and delivery of exactly the credentials that selection named.
 */
import type { WorkflowDeps } from '@archon/workflows/deps';
import { StoredCredentialDeliveryError } from '@archon/workflows/run-preflight';
import {
  findCredential,
  getCredentialStatus,
  readCredential,
  storedCredentialReader,
  type ReadCredential,
} from '../db/named-credentials';
import { deliverUserCredentials } from './delivery';
import { projectKeyOfCodebase, selectCredential } from './selection';

export const selectRunCredential: NonNullable<WorkflowDeps['selectRunCredential']> = async (
  codebaseId,
  vendor
) => {
  const selection = await selectCredential(vendor, await projectKeyOfCodebase(codebaseId));
  switch (selection.state) {
    case 'native':
      return { state: 'native' };
    case 'refused':
      return { state: 'refused', message: selection.message };
    case 'named':
      return {
        state: 'stored',
        name: selection.name,
        scope: selection.scope,
        kind: selection.kind,
        getStatus: () => getCredentialStatus(selection.id),
      };
  }
};

/**
 * Delivers only the named credentials, as per-provider request credentials. One that was
 * removed or cannot be used throws rather than disappearing and letting the provider use
 * another account. The exact decrypted values (`protectedValues`) travel beside the delivery
 * so the workflow subprocess boundary can scrub any echoed secret, including the tokens
 * inside an OAuth grant.
 */
export const deliverRunCredentials: NonNullable<WorkflowDeps['deliverRunCredentials']> = async (
  selected,
  destinations
) => {
  const read: ReadCredential[] = [];
  for (const { vendor, name } of selected) {
    const credential = await findCredential(vendor, name);
    if (!credential) {
      throw new StoredCredentialDeliveryError(vendor, { state: 'not_connected', source: 'archon' });
    }
    const stored = await readCredential(credential.id);
    if (stored.state !== 'usable') throw new StoredCredentialDeliveryError(vendor, stored);
    read.push({ id: credential.id, name, provider: vendor, cred: stored.credential });
  }
  return deliverUserCredentials(read, destinations, storedCredentialReader(read));
};
