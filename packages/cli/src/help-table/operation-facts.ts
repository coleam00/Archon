/**
 * What help says from the operator table: the text of each input flag, from the operation's
 * schema, and in the help of one operator command who may use the operation, what it deletes,
 * how it can refuse and what it returns.
 *
 * The one help module that imports the table, which loads every operation's implementation.
 * Only `routes/context.ts` loads it, when the help or usage it prints needs one of the two.
 */
import {
  type AnyOperation,
  operationRefusals,
  PERMISSION_PHRASES,
} from '@archon/core/operations/operation';
import { operatorOperations } from '@archon/core/operations/operator-operations';
import { resultOutline } from '@archon/core/operations/result-outline';
import { inputDescription } from '@archon/core/orchestrator/operation-tools';
import { formatSpecLine, type HelpOperation, type HelpSection } from '../help';
import { callerRefusalRows } from './command-refusals';
import type { OperationInput } from './types';

/** Why a permission that names other people does not stop the reader at a terminal. */
const CLI_CALLER =
  'The CLI acts as the operator, who may; in a chat turn it acts as the user who sent the message.';

/** What an operation's input means, as its schema describes it for every surface. */
export function inputText({ operation, key }: OperationInput): string {
  return inputDescription(operatorOperations[operation], key);
}

/** The sections of one operation, each titled with the mode that runs it. */
export function operationFacts({ name, mode }: HelpOperation): HelpSection[] {
  const operation: AnyOperation = operatorOperations[name];
  const { permission, deletes, result } = operation;
  const suffix = mode === undefined ? '' : ` ${mode}`;
  const who = PERMISSION_PHRASES[permission];
  return [
    {
      title: `Who may use it${suffix}:`,
      lines: [`  ${who}.${permission === 'anyone' ? '' : ` ${CLI_CALLER}`}`],
    },
    ...(deletes
      ? [{ title: `Deletes${suffix}:`, lines: deletes.split('\n').map(line => `  ${line}`) }]
      : []),
    {
      title: `Refusals${suffix} (refusal.code):`,
      lines: [
        ...operationRefusals(operation).map(({ code, meaning }) => formatSpecLine(code, meaning)),
        ...callerRefusalRows(operation.readOnly ? [] : ['dry_run']),
      ],
    },
    {
      title: `Result${suffix} (--json prints it whole, beside ok: true):`,
      lines: resultOutline(result).map(({ field, holds }) => formatSpecLine(field, holds)),
    },
  ];
}
