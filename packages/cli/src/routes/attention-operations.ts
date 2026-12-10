/**
 * How the CLI reaches each attention operation: the words that name its command, the flag
 * that selects it when its command also has another mode, and the flags that carry its input.
 * The CLI's dispatch, its project gate, its flag check, its input and its help usage all read
 * this one table, so a new operation is routed by its entry. Typed over the whole operation
 * table: an operation with no entry, or a flag that is not one of its input's keys, fails the
 * type-check here. It imports no command code, so dispatch stays light.
 */
import { CHAT_PROJECT_ID_ARG } from '@archon/paths/workflow-scope';
import type {
  AttentionOperation,
  AttentionOperationName,
  AttentionOperations,
} from '@archon/core/operations/attention-operations';
import { GLOBAL_FLAG_NAMES } from '../help-table/options';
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
   * `--data-file`, `--as` and the global flags are all the command takes.
   */
  input: readonly (keyof InputOf<Name> & string)[];
  usage: string;
}

const byRef = (flags: Flags): boolean =>
  flags.ref !== undefined || flags['data-file'] !== undefined;

export const ATTENTION_COMMAND_ROUTES = {
  get: {
    argv: ['workflow', 'attention'],
    selects: byRef,
    input: ['ref'],
    usage:
      'Usage: archon workflow attention --ref <ref> | --data-file <path|-> [--as <name>] [--json]',
  },
  answer: {
    argv: ['workflow', 'answer'],
    selects: byRef,
    input: ['ref', 'choose', 'recommended', 'text'],
    usage:
      'Usage: archon workflow answer --ref <ref> [--choose <id>... | --recommended] [--text <text>] [--as <name>] [--json]\n' +
      '       archon workflow answer --data-file <path|-> [--as <name>] [--json]',
  },
  withdraw: {
    argv: ['workflow', 'withdraw'],
    selects: () => true,
    input: ['ref'],
    usage:
      'Usage: archon workflow withdraw --ref <ref> | --data-file <path|-> [--as <name>] [--json]',
  },
} as const satisfies { [Name in AttentionOperationName]: AttentionCommandRoute<Name> };

/** The flags every operation takes besides its input flags: its input as JSON, and the answerer. */
const OPERATION_FLAGS = ['data-file', 'as'];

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
 * Run attention operation `name` from its command. A positional, or a flag the operation does
 * not read, is refused rather than dropped: `withdraw --ref x --choose a` must not withdraw.
 */
export async function runAttentionOperation(
  route: WorkflowRoute,
  name: AttentionOperationName
): Promise<number> {
  const { positionals, values, json, commands } = route;
  const { usage } = ATTENTION_COMMAND_ROUTES[name];
  const input: readonly string[] = ATTENTION_COMMAND_ROUTES[name].input;
  const given = Object.keys(values).filter(flag => values[flag] !== undefined);
  // A ref is read across the install; reading it within one project is not built yet.
  if (given.includes(CHAT_PROJECT_ID_ARG))
    return await fail(
      json,
      `--${CHAT_PROJECT_ID_ARG} does not apply to a ref: a ref names one item across the install, and project scope on refs comes in a later change.\n${usage}`
    );
  const stray = given.find(
    flag => !input.includes(flag) && !OPERATION_FLAGS.includes(flag) && !GLOBAL_FLAG_NAMES.has(flag)
  );
  if (stray !== undefined)
    return await fail(json, `--${stray} does not apply to this command.\n${usage}`);
  if (positionals[2] !== undefined)
    return await fail(json, `'${positionals[2]}' does not apply to this command.\n${usage}`);
  return await commands.attentionOperationCommand(route.host, name, values, json);
}
