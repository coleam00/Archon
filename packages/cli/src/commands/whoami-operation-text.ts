/**
 * How `archon operator whoami` reads as CLI text. The command is the operator table's
 * (`./operator-operations`).
 */
import type { ResultOf } from '@archon/core/operations/operation';
import type { whoamiOperationEntries } from '@archon/core/operations/whoami-operation';
import { claimHolderText } from '@archon/workflows/schemas/attention-claim';
import type { OperationText } from './operator-operations';

type WhoamiEntries = typeof whoamiOperationEntries;

function whoamiText(result: ResultOf<WhoamiEntries['operatorWhoami']>): string {
  const { by, byProof, role, mayAdmin, person } = result;
  const known = [person?.name, person?.email].filter(Boolean).join(', ');
  return [
    by === null
      ? 'The request names nobody.'
      : `You act as ${claimHolderText(by, byProof)}${known === '' ? '' : `: ${known}`}.`,
    role === null ? 'You have no role.' : `Your role is ${role}.`,
    `You ${mayAdmin ? 'may' : 'may not'} use admin operations.`,
  ].join('\n');
}

/** What the whoami operation prints. */
export const WHOAMI_OPERATION_TEXT: {
  [Name in keyof WhoamiEntries]: OperationText<WhoamiEntries[Name]>;
} = {
  operatorWhoami: { text: async result => whoamiText(result) },
};
