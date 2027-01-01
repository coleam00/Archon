/**
 * How the CLI reaches each operation it serves: from the CLI address in its declaration, the
 * words that name its command, the flag that selects it when its command also has another
 * mode, and the flags that carry its input. The CLI's argument parser, its dispatch, its
 * project gate, its flag check and its help read only declarations, which are plain data, so
 * routing loads no operation; an operation's implementation loads when it runs.
 */
import type {
  CliAddress,
  CliInputFlag,
  OperationDeclaration,
} from '@archon/core/operations/operation';
import {
  operatorDeclarations,
  type OperatorDeclarations,
} from '@archon/core/operations/operator-declarations';
import { kebab } from '@archon/core/operations/operation-names';
import { type CliFlag, declaredFlags, inputFlagName } from '../args';
import { fail } from './context';
import type { WorkflowCommandRoute } from './workflow';
import type { CliExit } from '../utils/exit-codes';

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
  run(route: WorkflowCommandRoute, name: keyof T & string): Promise<CliExit>;
}

/** The operator operations, each run over a workflow host the operation builds. */
export const operatorCliOperations: CliOperations<OperatorDeclarations> = {
  declarations: operatorDeclarations,
  run: (route, name) =>
    route.commands.cliOperatorOperation(name, route.values, route.json, {
      forgeTrustedEnv: route.forgeTrustedEnv,
      cwd: route.effectiveCwd,
      caller: route.caller,
    }),
};

/** The flags an operation takes besides its input flags: its input as JSON, and the answerer (`takesAs`). */
export const OPERATION_FLAGS = ['data-file', 'as'] as const satisfies readonly CliFlag[];
type OperationFlag = (typeof OPERATION_FLAGS)[number];

/** The value placeholder of each of those flags. */
export const OPERATION_FLAG_VALUES: Readonly<Record<OperationFlag, string>> = {
  'data-file': '<path|->',
  as: '<name>',
};

/** An operation its command runs when no flag selects another: `workflow run` is `runStart`. */
export function isPathDefault(cli: CliAddress): boolean {
  return cli.selectedBy === undefined && cli.modeFlag === undefined;
}

/**
 * Whether `--data-file` carries `cli`'s input. It is the input of its command's default
 * operation, so one a flag selects beside such a default (`workflow runs --since`) takes flags only.
 */
export function takesDataFile(
  cli: CliAddress,
  declarations: Declarations = operatorDeclarations
): boolean {
  const command = cli.command.join(' ');
  return (
    cli.selectedBy === undefined ||
    !Object.values(declarations).some(
      other => isPathDefault(other.cli) && other.cli.command.join(' ') === command
    )
  );
}

/**
 * The operation flags `cli` takes: `--data-file` where it carries the input (`takesDataFile`),
 * `--as` where the operation records the declared name (`takesAs`).
 */
function takenOperationFlags(cli: CliAddress): readonly OperationFlag[] {
  return OPERATION_FLAGS.filter(flag => (flag === 'as' ? cli.takesAs : takesDataFile(cli)));
}

/**
 * The flags one operation reads besides the global flags: its input flags, in kebab case,
 * its mode flag, and the operation flags it takes.
 */
export function operationFlags(cli: CliAddress): readonly string[] {
  return [...declaredFlags({ cli }).map(([flag]) => flag), ...takenOperationFlags(cli)];
}

/** How the input flag of `key` is written with its value placeholder: `--ref <ref>`, or `--all`. */
export function inputFlagSpec(key: string, input: CliInputFlag): string {
  const flag = inputFlagName(key, input);
  return 'value' in input ? `--${flag} ${input.value}` : `--${flag}`;
}

/** How a call gives the input `key`: by the word after the command, or by its flag. */
function inputSpec(cli: CliAddress, key: string, input: CliInputFlag): string {
  return key === cli.word && 'value' in input ? input.value : inputFlagSpec(key, input);
}

/** The input of `cli` that is a secret, if it takes one: the CLI reads it from standard input. */
export function secretInput(cli: CliAddress): { key: string; input: CliInputFlag } | undefined {
  for (const [key, input] of Object.entries(cli.input))
    if (input?.kind === 'secret') return { key, input };
  return undefined;
}

/** The inputs of `cli` its argv gives, in declaration order, the one its word gives first. */
function inputFlags(cli: CliAddress): { key: string; input: CliInputFlag }[] {
  const inputs = Object.entries(cli.input).flatMap(([key, input]) =>
    input === undefined || input.kind === 'secret' ? [] : [{ key, input }]
  );
  return [
    ...inputs.filter(({ key }) => key === cli.word),
    ...inputs.filter(({ key }) => key !== cli.word),
  ];
}

/**
 * The sentence naming the flags a call left out, from the ways `parseOperationInput` found to
 * complete its input: `Missing --run <run-id>, or --project <project> and --item <key>.` Flags
 * are in declaration order; a key no flag carries is named as itself. Undefined for no ways, and
 * for one that lacks only the secret, which is read after the flags.
 */
export function missingFlags(
  cli: CliAddress,
  ways: readonly (readonly string[])[]
): string | undefined {
  const secret = secretInput(cli)?.key;
  const asked = ways.map(keys => keys.filter(key => key !== secret));
  if (asked.length === 0 || asked.some(keys => keys.length === 0)) return undefined;
  const flags = inputFlags(cli);
  const named = asked.map(keys =>
    [
      ...flags
        .filter(({ key }) => keys.includes(key))
        .map(({ key, input }) => inputSpec(cli, key, input)),
      ...keys.filter(key => cli.input[key] === undefined),
    ].join(' and ')
  );
  return `Missing ${named.join(', or ')}.`;
}

/**
 * The command line of `cli`'s operation, as usage and help show it: its command, its mode
 * flag, then its input flags in declaration order (a pairs flag's `files` flag after it), bare when the call must give it (marked
 * `required`) or it selects the operation (`selectedBy`), else in brackets, a repeatable one
 * marked `...`; then its switches, the operation flags and `--json`. The list is flat: which
 * inputs go together (`--run`, or `--project` with `--item`) is what `missingFlags` tells a
 * call that leaves one out.
 */
export function operationSpec(cli: CliAddress): string {
  const repeatable = (input: CliInputFlag): boolean =>
    input.kind === 'strings' || input.kind === 'pairs';
  return [
    ...cli.command,
    ...(cli.modeFlag === undefined ? [] : [`--${cli.modeFlag.flag}`]),
    ...inputFlags(cli).flatMap(({ key, input }) => {
      const spec = inputSpec(cli, key, input);
      const shown = input.required || key === cli.selectedBy ? spec : `[${spec}]`;
      const files =
        input.files !== undefined ? [`[--${input.files.flag} ${input.files.value}]...`] : [];
      return [repeatable(input) ? `${shown}...` : shown, ...files];
    }),
    ...Object.keys(cli.switches ?? {}).map(flag => `[--${flag}]`),
    ...takenOperationFlags(cli).map(flag => `[--${flag} ${OPERATION_FLAG_VALUES[flag]}]`),
    '[--json]',
  ].join(' ');
}

/** The usage line of `cli`'s operation, and what it reads from standard input. */
export function operationUsage(cli: CliAddress): string {
  const usage = `Usage: archon ${operationSpec(cli)}`;
  const secret = secretInput(cli);
  return secret === undefined ? usage : `${usage}\nStandard input: ${secret.input.description}`;
}

/** Whether `positionals` begin with every word of `cli`'s command. */
function onCommand(cli: CliAddress, positionals: readonly string[]): boolean {
  return cli.command.every((word, index) => positionals[index] === word);
}

/**
 * Whether these flags select `cli`'s operation on its command, by the rule the address
 * states: its mode flag alone; else its `selectedBy` flag, or `--data-file` where that carries
 * its input; else always.
 */
function selects(cli: CliAddress, flags: Flags, declarations: Declarations): boolean {
  if (cli.modeFlag !== undefined) return flags[cli.modeFlag.flag] === true;
  return (
    cli.selectedBy === undefined ||
    flags[kebab(cli.selectedBy)] !== undefined ||
    (flags['data-file'] !== undefined && takesDataFile(cli, declarations))
  );
}

/**
 * The declared operation that `archon <positionals>` with these flags runs, if any: one on the
 * longest command the positionals begin with. An operation whose mode flag is given wins over
 * one `--data-file` would select, so `isolation cleanup --merged --data-file <f>` runs the
 * merged cleanup; and one its `selectedBy` flag selects over the one its command runs without.
 * Read by `modeOf` (`../accepted-flags`), which also knows the command modes a flag selects.
 */
export function operationOf<T extends Declarations>(
  declarations: T,
  positionals: readonly string[],
  flags: Flags
): (keyof T & string) | undefined {
  const matching = (Object.keys(declarations) as (keyof T & string)[]).filter(name =>
    onCommand(declarations[name].cli, positionals)
  );
  const longest = Math.max(0, ...matching.map(name => declarations[name].cli.command.length));
  const names = matching.filter(name => declarations[name].cli.command.length === longest);
  const selected = names.filter(name => selects(declarations[name].cli, flags, declarations));
  return (
    selected.find(name => declarations[name].cli.modeFlag !== undefined) ??
    selected.find(name => declarations[name].cli.selectedBy !== undefined) ??
    selected[0]
  );
}

/**
 * Why `cli`'s command refuses these positionals, if it does: past its command an operation reads
 * only its `word`, and any other would be dropped. Its flags were checked before dispatch (`modeOf`).
 * Beside a secret the stray word is most likely the secret itself, so it is not repeated.
 */
export function operationPositionalRefusal(
  cli: CliAddress,
  positionals: readonly string[]
): string | undefined {
  const stray = positionals[cli.command.length + (cli.word === undefined ? 0 : 1)];
  if (stray === undefined) return undefined;
  const secret = secretInput(cli);
  const refusal =
    secret === undefined
      ? `'${stray}' does not apply to this command.`
      : `The ${secret.key} is read from standard input, never from an argument.`;
  return `${refusal}\n${operationUsage(cli)}`;
}

/** `route` with the word after `cli`'s command as the value of the input it gives. */
function withWord(cli: CliAddress, route: WorkflowCommandRoute): WorkflowCommandRoute {
  const word = route.positionals[cli.command.length];
  const input = cli.word === undefined ? undefined : cli.input[cli.word];
  if (cli.word === undefined || input === undefined || word === undefined) return route;
  return { ...route, values: { ...route.values, [inputFlagName(cli.word, input)]: word } };
}

/** Run operation `name` of `operations` from its command, once its argv is checked. */
export async function runOperation<T extends Declarations>(
  route: WorkflowCommandRoute,
  operations: CliOperations<T>,
  name: keyof T & string
): Promise<CliExit> {
  const { positionals, json } = route;
  const { cli } = operations.declarations[name];
  const refusal = operationPositionalRefusal(cli, positionals);
  if (refusal !== undefined) return await fail(json, refusal);
  return await operations.run(withWord(cli, route), name);
}
