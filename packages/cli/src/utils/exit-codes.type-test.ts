import type { AnyOperation } from '@archon/core/operations/operation';
import type { OperationText } from '../commands/operator-operations';
import { commandExit, type CliExit, type CommandExit, operationExit } from './exit-codes';

// A command ends only with 0, 1 or a code its declaration lists, which its help prints: each
// other code below fails type-check, so type-check fails here if dispatch ever accepts one.
// Never called; it is only type-checked.
export function dispatchRefusesUnlistedCodes(state: CommandExit<'state'>): CliExit[] {
  return [
    0,
    1,
    commandExit('state', state),
    // @ts-expect-error a bare code no declaration lists
    4,
    // @ts-expect-error a command's own code that did not pass through its declaration
    state,
    // @ts-expect-error a code another declaration lists, not this command's
    commandExit('state', 130),
    // @ts-expect-error a code the operation does not declare
    operationExit('runAbandon', 3),
  ];
}

export const unlistedOperationCode: Pick<OperationText<AnyOperation, 'runAbandon'>, 'exitCode'> = {
  // @ts-expect-error a result code on an operation that declares none
  exitCode: () => 3,
};
