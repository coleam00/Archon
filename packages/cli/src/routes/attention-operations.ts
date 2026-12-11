/**
 * How the CLI reaches each attention operation: the words that name its command, the flag
 * that selects it when its command also has another mode, and the flags that carry its input.
 * The CLI's dispatch, its project gate, its accepted flags (`accepted-flags.ts`), its mode
 * check, its input and its help usage all read this one table, so a new operation is routed by
 * its entry. Typed over the whole operation table: an operation with no entry, or a flag that is
 * not one of its input's keys, fails the type-check here. It imports no command code, so dispatch stays light.
 */
import { CHAT_PROJECT_ID_ARG } from '@archon/paths/workflow-scope';
import type {
  AttentionOperation,
  AttentionOperationName,
  AttentionOperations,
} from '@archon/core/operations/attention-operations';
import { type CliFlag, GLOBAL_FLAGS } from '../args';
import { fail } from './context';
import type { WorkflowRoute } from './workflow';

type Flags = Record<string, unknown>;

type InputOf<Name extends AttentionOperationName> =
  AttentionOperations[Name] extends AttentionOperation<string, infer Input, infer _R, infer _C>
    ? Input
    : never;

interface AttentionCommandRoute<Name extends AttentionOperationName> {
  /** The words after `archon` that name the command. */
  argv: readonly ['workflow', string];
  /** Whether the command's flags select this operation rather than the command's other mode. */
  selects(flags: Flags): boolean;
  /**
   * The flags that carry the operation's input, each named as the input key it fills. These,
   * `--data-file` when `dataFile` is set, `--as` and the global flags are all the command
   * takes.
   */
  input: readonly (keyof InputOf<Name> & string)[];
  /**
   * Whether the whole input may come as JSON from `--data-file <path|->` instead. `answer`
   * takes none: a pause is answered only with `--ref` (issue 7573).
   */
  dataFile: boolean;
  usage: string;
}

const byRef = (flags: Flags): boolean =>
  flags.ref !== undefined || flags['data-file'] !== undefined;

export const ATTENTION_COMMAND_ROUTES = {
  get: {
    argv: ['workflow', 'attention'],
    selects: byRef,
    input: ['ref'],
    dataFile: true,
    usage:
      'Usage: archon workflow attention --ref <ref> | --data-file <path|-> [--as <name>] [--json]',
  },
  answer: {
    argv: ['workflow', 'answer'],
    selects: () => true,
    input: ['ref', 'choose', 'recommended', 'text'],
    dataFile: false,
    usage:
      'Usage: archon workflow answer --ref <ref> [--choose <id>... | --recommended] [--text <text>] [--as <name>] [--json]',
  },
  withdraw: {
    argv: ['workflow', 'withdraw'],
    selects: () => true,
    input: ['ref'],
    dataFile: true,
    usage:
      'Usage: archon workflow withdraw --ref <ref> | --data-file <path|-> [--as <name>] [--json]',
  },
} as const satisfies { [Name in AttentionOperationName]: AttentionCommandRoute<Name> };

/**
 * The flags operation `name`'s command takes besides its input flags: the answerer, and its
 * input as JSON where the command takes that (`dataFile`).
 */
export function operationFlags(name: AttentionOperationName): readonly CliFlag[] {
  return ATTENTION_COMMAND_ROUTES[name].dataFile ? ['data-file', 'as'] : ['as'];
}

const NAMES = Object.keys(ATTENTION_COMMAND_ROUTES) as AttentionOperationName[];

/** The attention operation `workflow <subcommand>` with these flags runs, if any. */
export function attentionOperationOf(
  subcommand: string | undefined,
  flags: Flags
): AttentionOperationName | undefined {
  return NAMES.find(name => {
    const route = ATTENTION_COMMAND_ROUTES[name];
    return route.argv[1] === subcommand && route.selects(flags);
  });
}

/**
 * Run attention operation `name` from its command. A positional, or a flag only the command's
 * other mode reads, is refused rather than dropped: `answer --ref x --occurrence y` must not
 * answer. Flags no mode of the command reads were refused before dispatch.
 */
export async function runAttentionOperation(
  route: WorkflowRoute,
  name: AttentionOperationName
): Promise<number> {
  const { positionals, values, json, commands } = route;
  const { usage } = ATTENTION_COMMAND_ROUTES[name];
  const accepted: readonly string[] = [
    ...ATTENTION_COMMAND_ROUTES[name].input,
    ...operationFlags(name),
    ...GLOBAL_FLAGS,
  ];
  const given = Object.keys(values).filter(flag => values[flag] !== undefined);
  // A ref is read across the install; reading it within one project is not built yet.
  if (given.includes(CHAT_PROJECT_ID_ARG))
    return await fail(
      json,
      `--${CHAT_PROJECT_ID_ARG} does not apply to a ref: a ref names one item across the install, and project scope on refs comes in a later change.\n${usage}`
    );
  const stray = given.find(flag => !accepted.includes(flag));
  if (stray !== undefined)
    return await fail(json, `--${stray} does not apply to this command.\n${usage}`);
  if (positionals[2] !== undefined)
    return await fail(json, `'${positionals[2]}' does not apply to this command.\n${usage}`);
  return await commands.attentionOperationCommand(route.host, name, values, json);
}
