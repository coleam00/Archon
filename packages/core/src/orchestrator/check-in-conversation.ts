import type { RecordSurface } from '@archon/workflows/schemas/record-surface';
import {
  invokeOperation,
  type OperationOutcome,
  type RefusalOf,
  type ResultOf,
} from '../operations/operation';
import { type OperatorDeps, operatorOperations } from '../operations/operator-operations';
import type { RunActor } from '../operations/run-authorization';
import { resolveProjectClaim } from '../operations/run-target';
import type { Conversation } from '../types';

type Check = (typeof operatorOperations)['workflowValidate'];

/**
 * Check workflows for a conversation through the operator table's `workflowValidate`. The
 * assistant writes in the conversation's own checkout when it has one, such as a run's worktree,
 * so a check of the conversation's project that names no checkout reads that one.
 * `conversation` is as its turn began: a start in the same turn can move the conversation, and
 * not the folder the assistant works in.
 */
export async function checkInConversation(
  conversation: Pick<Conversation, 'codebase_id' | 'cwd'>,
  operatorDeps: OperatorDeps,
  raw: unknown,
  actor: RunActor,
  via: RecordSurface
): Promise<OperationOutcome<ResultOf<Check>, RefusalOf<Check>>> {
  const { codebase_id, cwd } = conversation;
  return invokeOperation(
    operatorOperations.workflowValidate,
    operatorDeps,
    raw,
    actor,
    via,
    async input => {
      if (cwd === null || input.checkout !== undefined) return input;
      const named = await resolveProjectClaim(operatorDeps.workflowCheck.codebases, input.project);
      return named.ok && named.project.id === codebase_id ? { ...input, checkout: cwd } : input;
    }
  );
}
