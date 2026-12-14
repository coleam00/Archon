/**
 * How the CLI reaches each operation it serves: from the CLI address in its declaration, the
 * words that name its command, the flag that selects it when its command also has another
 * mode, and the flags that carry its input. The CLI's argument parser, its dispatch, its
 * project gate, its flag check and its help read only declarations, which are plain data, so
 * routing loads no operation; an operation's implementation loads when it runs.
 */
import type { CliAddress, OperationDeclaration } from '@archon/core/operations/operation';
import {
  operatorDeclarations,
  type OperatorDeclarations,
} from '@archon/core/operations/operator-declarations';
import { type CliFlag, inputFlag } from '../args';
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
    route.commands.operatorOperationCommand(
      route.host,
      name,
      route.values,
      route.json,
      route.forgeTrustedEnv,
      route.effectiveCwd
    ),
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
  if (cli.modeFlag !== undefined) return flags[cli.modeFlag.flag] === true;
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
 * The subcommands the declared operations serve under `command`, for the usage of a command
 * word only operations serve (`archon hold` with no or an unknown subcommand).
 */
export function operationSubcommands(
  declarations: Declarations,
  command: string | undefined
): string[] {
  return Object.values(declarations).flatMap(({ cli }) =>
    cli.command[0] === command ? [cli.command[1]] : []
  );
}

/**
 * Why `cli`'s command refuses these positionals, if it does: an operation reads none past its
 * command, and one would be dropped. Its flags were checked before dispatch (`modeOf`).
 */
export function operationPositionalRefusal(
  cli: CliAddress,
  positionals: readonly string[]
): string | undefined {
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
  const { positionals, json } = route;
  const refusal = operationPositionalRefusal(operations.declarations[name].cli, positionals);
  if (refusal !== undefined) return await fail(json, refusal);
  return await operations.run(route, name);
}
