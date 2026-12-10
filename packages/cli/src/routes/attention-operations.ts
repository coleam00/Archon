/**
 * How the CLI reaches each attention operation: the words that name its command, the flag
 * that selects it when its command also has another mode, and the flags it takes. The CLI's
 * dispatch, its project gate and its help usage all read this one table, so a new operation
 * is routed by its entry. Typed over the whole operation table: an operation with no entry
 * fails the type-check here. It imports no command code, so dispatch stays light.
 */
import type { AttentionOperationName } from '@archon/core/operations/attention-operations';
import { fail } from './context';
import type { WorkflowRoute } from './workflow';

type Flags = Record<string, unknown>;

interface AttentionCommandRoute {
  /** The words after `archon` that name the command. */
  argv: readonly ['workflow', string];
  /** Whether the command's flags select this operation rather than the command's other mode. */
  selects(flags: Flags): boolean;
  /** The flags the operation reads; every other flag but the global ones is refused. */
  flags: readonly string[];
  usage: string;
}

const byRef = (flags: Flags): boolean =>
  flags.ref !== undefined || flags['data-file'] !== undefined;

export const ATTENTION_COMMAND_ROUTES = {
  get: {
    argv: ['workflow', 'attention'],
    selects: byRef,
    flags: ['ref', 'data-file', 'as'],
    usage:
      'Usage: archon workflow attention --ref <ref> | --data-file <path|-> [--as <name>] [--json]',
  },
  answer: {
    argv: ['workflow', 'answer'],
    selects: byRef,
    flags: ['ref', 'choose', 'recommended', 'text', 'data-file', 'as'],
    usage:
      'Usage: archon workflow answer --ref <ref> [--choose <id>... | --recommended] [--text <text>] [--as <name>] [--json]\n' +
      '       archon workflow answer --data-file <path|-> [--as <name>] [--json]',
  },
  withdraw: {
    argv: ['workflow', 'withdraw'],
    selects: () => true,
    flags: ['ref', 'data-file', 'as'],
    usage:
      'Usage: archon workflow withdraw --ref <ref> | --data-file <path|-> [--as <name>] [--json]',
  },
} as const satisfies Record<AttentionOperationName, AttentionCommandRoute>;

/** The flags every command takes: output, working directory and help. */
const GLOBAL_FLAGS: readonly string[] = ['json', 'cwd', 'quiet', 'verbose', 'help'];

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
  const flags: readonly string[] = ATTENTION_COMMAND_ROUTES[name].flags;
  const stray = Object.keys(values).find(
    flag => values[flag] !== undefined && !flags.includes(flag) && !GLOBAL_FLAGS.includes(flag)
  );
  if (stray !== undefined)
    return await fail(json, `--${stray} does not apply to this command.\n${usage}`);
  if (positionals[2] !== undefined)
    return await fail(json, `'${positionals[2]}' does not apply to this command.\n${usage}`);
  return await commands.attentionOperationCommand(route.host, name, values, json);
}
