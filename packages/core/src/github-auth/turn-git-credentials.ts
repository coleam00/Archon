/**
 * The git credentials of the chat turns this process is answering: held in memory for as long
 * as a turn lasts, and only as a hash. The credential source (`git-credential-source.ts`) runs
 * in the same process and refuses a turn that is no longer held.
 */
import { randomUUID } from 'node:crypto';
import {
  formatGitCredential,
  hashGitCredentialSecret,
  newGitCredential,
} from '@archon/workflows/run-git-credential-binding';

export interface HeldTurn {
  credentialHash: string;
  codebaseId: string;
}

const held = new Map<string, HeldTurn>();

const TURN_HOLDER_PATTERN = /^turn-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** Whether `holder` names a chat turn. A run's holder is its bare UUID, so neither is the other. */
export function isTurnHolder(holder: string): boolean {
  return TURN_HOLDER_PATTERN.test(holder);
}

/** The turn `holder` names, or undefined once it has ended. */
export function heldTurn(holder: string): HeldTurn | undefined {
  return held.get(holder);
}

/** A git credential for one chat turn on project `codebaseId`, which answers until `release`. */
export function holdTurnGitCredential(codebaseId: string): {
  credential: string;
  release: () => void;
} {
  const credential = newGitCredential(`turn-${randomUUID()}`);
  held.set(credential.holder, {
    credentialHash: hashGitCredentialSecret(credential.secret),
    codebaseId,
  });
  return {
    credential: formatGitCredential(credential),
    release: () => {
      held.delete(credential.holder);
    },
  };
}
