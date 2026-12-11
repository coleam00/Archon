/**
 * How the CLI reaches each operation it serves: from the CLI address in its declaration, the
 * words that name its command, the flag that selects it when its command also has another
 * mode, and the flags that carry its input. The CLI's argument parser, its dispatch, its
 * project gate and its flag check read only declarations, which are plain data, so routing
 * loads no operation; an operation's implementation loads when it runs.
 */
import { CHAT_PROJECT_ID_ARG } from '@archon/paths/workflow-scope';
import type { CliAddress, OperationDeclaration } from '@archon/core/operations/operation';
import {
  operatorDeclarations,
  type OperatorDeclarations,
} from '@archon/core/operations/operator-declarations';
import { type CliFlag, declaredFlags, GLOBAL_FLAGS, inputFlag } from '../args';
import { fail } from './context';
import type { WorkflowRoute } from './workflow';

type Flags = Record<string, unknown>;

/** Operation declarations by name: what the CLI routes on. */
export type Declarations = Readonly<Record<string, OperationDeclaration>>;

/**
 * The operations a CLI serves: their declarations, and how one of them runs over the CLI's
 * workflow route, which loads its implementation and builds the deps it reads. The CLI
 * serves `operatorCliOperations`; a test hands `runCli` a fixture table, whose entries are
 * declarations too, to drive it through the same parse and dispatch.
 */
export interface CliOperations<T extends Declarations = Declarations> {
  declarations: T;
  run(route: WorkflowRoute, name: keyof T & string): Promise<number>;
}

/** The operator operations, run over the CLI's workflow host. */
export const operatorCliOperations: CliOperations<OperatorDeclarations> = {
  declarations: operatorDeclarations,
  run: (route, name) =>
    route.commands.operatorOperationCommand(route.host, name, route.values, route.json),
};

/** The flags every operation takes besides its input flags: its input as JSON, and the answerer. */
export const OPERATION_FLAGS = ['data-file', 'as'] as const satisfies readonly CliFlag[];

function onCommand(
  cli: CliAddress,
  command: string | undefined,
  subcommand: string | undefined
): boolean {
  return cli.command[0] === command && cli.command[1] === subcommand;
}

/**
 * Whether these flags select `cli`'s operation on its command, by the rule the address
 * states: its mode flag alone; else its `selectedBy` flag or `--data-file`; else always.
 */
function selects(cli: CliAddress, flags: Flags): boolean {
  if (cli.modeFlag !== undefined) return flags[cli.modeFlag] === true;
  return (
    cli.selectedBy === undefined ||
    flags[inputFlag(cli.selectedBy)] !== undefined ||
    flags['data-file'] !== undefined
  );
}

/**
 * The declared operation that `<command> <subcommand>` with these flags runs, if any. An
 * operation whose mode flag is given wins over one `--data-file` would select, so
 * `isolation cleanup --merged --data-file <f>` runs the merged cleanup.
 */
export function operationOf<T extends Declarations>(
  declarations: T,
  command: string | undefined,
  subcommand: string | undefined,
  flags: Flags
): (keyof T & string) | undefined {
  const names = (Object.keys(declarations) as (keyof T & string)[]).filter(name =>
    onCommand(declarations[name].cli, command, subcommand)
  );
  const byMode = names.find(
    name => declarations[name].cli.modeFlag !== undefined && selects(declarations[name].cli, flags)
  );
  return byMode ?? names.find(name => selects(declarations[name].cli, flags));
}

/**
 * Why `cli`'s command refuses these flags or positionals, if it does. A positional, or a flag
 * only the command's other mode reads, is refused rather than dropped: `answer --ref x
 * --occurrence y` must not answer. Flags no mode of the command reads were refused before
 * dispatch (`accepted-flags.ts`).
 */
export function operationArgvRefusal(
  cli: CliAddress,
  positionals: readonly string[],
  flags: Flags
): string | undefined {
  const given = Object.keys(flags).filter(flag => flags[flag] !== undefined);
  // An operation's scope is its input; a project flag would be silently ignored.
  if (given.includes(CHAT_PROJECT_ID_ARG))
    return `--${CHAT_PROJECT_ID_ARG} does not apply to ${cli.noProjectScope ?? "this command: an operation's scope is its input."}\n${cli.usage}`;
  const accepted: readonly string[] = [
    ...declaredFlags({ cli }).map(([flag]) => flag),
    ...OPERATION_FLAGS,
    ...GLOBAL_FLAGS,
  ];
  const stray = given.find(flag => !accepted.includes(flag));
  if (stray !== undefined) return `--${stray} does not apply to this command.\n${cli.usage}`;
  if (positionals[2] !== undefined)
    return `'${positionals[2]}' does not apply to this command.\n${cli.usage}`;
  return undefined;
}

/** Run operation `name` of `operations` from its command, once its argv is checked. */
export async function runOperation<T extends Declarations>(
  route: WorkflowRoute,
  operations: CliOperations<T>,
  name: keyof T & string
): Promise<number> {
  const { positionals, values, json } = route;
  const refusal = operationArgvRefusal(operations.declarations[name].cli, positionals, values);
  if (refusal !== undefined) return await fail(json, refusal);
  return await operations.run(route, name);
}
