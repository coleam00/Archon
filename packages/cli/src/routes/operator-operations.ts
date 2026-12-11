/**
 * How the CLI reaches each operator operation: from the CLI address on its entry in the
 * operator table, the words that name its command, the flag that selects it when its command
 * also has another mode, and the flags that carry its input. The CLI's dispatch, its project
 * gate and its flag check read that address, so a new entry is routed by its own data.
 */
import { CHAT_PROJECT_ID_ARG } from '@archon/paths/workflow-scope';
import {
  operationNames,
  type CliAddress,
  type OperationTable,
} from '@archon/core/operations/operation';
import {
  operatorOperations,
  type OperatorOperationName,
} from '@archon/core/operations/operator-operations';
import { GLOBAL_FLAG_NAMES } from '../help-table/options';
import { fail } from './context';
import type { WorkflowRoute } from './workflow';

type Flags = Record<string, unknown>;

/** The flags every operation takes besides its input flags: its input as JSON, and the answerer. */
const OPERATION_FLAGS = ['data-file', 'as'];

function selects(
  cli: CliAddress,
  command: string | undefined,
  subcommand: string | undefined,
  flags: Flags
): boolean {
  return (
    cli.command[0] === command &&
    cli.command[1] === subcommand &&
    (cli.selectedBy === undefined ||
      flags[cli.selectedBy] !== undefined ||
      flags['data-file'] !== undefined)
  );
}

/** The operation of `table` that `<command> <subcommand>` with these flags runs, if any. */
export function operationOf<T extends OperationTable>(
  table: T,
  command: string | undefined,
  subcommand: string | undefined,
  flags: Flags
): (keyof T & string) | undefined {
  return operationNames(table).find(name => selects(table[name].cli, command, subcommand, flags));
}

/** The operator operation `<command> <subcommand>` with these flags runs, if any. */
export function operatorOperationOf(
  command: string | undefined,
  subcommand: string | undefined,
  flags: Flags
): OperatorOperationName | undefined {
  return operationOf(operatorOperations, command, subcommand, flags);
}

/**
 * Why `cli`'s command refuses these flags or positionals, if it does. A positional, or a
 * flag the operation does not read, is refused rather than dropped: `withdraw --ref x
 * --choose a` must not withdraw.
 */
export function operationArgvRefusal(
  cli: CliAddress,
  positionals: readonly string[],
  flags: Flags
): string | undefined {
  const given = Object.keys(flags).filter(flag => flags[flag] !== undefined);
  // An operation's scope is its input; a project flag would be silently ignored.
  if (given.includes(CHAT_PROJECT_ID_ARG))
    return `--${CHAT_PROJECT_ID_ARG} does not apply to this command: an operation's scope is its input.\n${cli.usage}`;
  const input: readonly string[] = cli.input;
  const stray = given.find(
    flag => !input.includes(flag) && !OPERATION_FLAGS.includes(flag) && !GLOBAL_FLAG_NAMES.has(flag)
  );
  if (stray !== undefined) return `--${stray} does not apply to this command.\n${cli.usage}`;
  if (positionals[2] !== undefined)
    return `'${positionals[2]}' does not apply to this command.\n${cli.usage}`;
  return undefined;
}

/** Run operator operation `name` from its command, once its argv is checked. */
export async function runOperatorOperation(
  route: WorkflowRoute,
  name: OperatorOperationName
): Promise<number> {
  const { positionals, values, json, commands } = route;
  const refusal = operationArgvRefusal(operatorOperations[name].cli, positionals, values);
  if (refusal !== undefined) return await fail(json, refusal);
  return await commands.operatorOperationCommand(route.host, name, values, json);
}
