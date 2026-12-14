/**
 * Pure pre-dispatch argv guards for the CLI.
 *
 * These checks run before any command dispatch and perform no I/O, so they are
 * extracted here — free of the module-load side effects cli.ts carries (env
 * loading, provider registration, `main()` invocation) — so tests can pin
 * their messages in-process instead of paying a full interpreter startup per
 * case. Each guard returns the error message to print before exiting 1, or
 * undefined when the invocation is allowed.
 */
import { CHAT_PROJECT_ID_ARG } from '@archon/paths/workflow-scope';
import { DID_YOU_MEAN, modeOf, workflowSubcommands } from './accepted-flags';
import type { CliFlag } from './args';
import type { Declarations } from './routes/operator-operations';

export const RUN_PROJECT_CONFLICT_FLAGS = ['folder', 'base-branch', 'dry-run'] as const;

/**
 * Refuses the first flag, in argv order, that the mode argv selects does not read (`modeOf`).
 * A command mode names its path and the related flags it does read; an operation shows its
 * usage, and says why the chat project scope does not apply to it. A command the declaration
 * does not know is left to the unknown-command refusal.
 */
export function rejectUndeclaredFlag(
  positionals: readonly string[],
  values: Readonly<Record<string, unknown>>,
  declarations?: Declarations
): string | undefined {
  const mode = modeOf(positionals, values, declarations);
  if (mode === undefined) return undefined;
  const stray = Object.keys(values).find(
    flag => values[flag] !== undefined && !mode.flags.has(flag)
  );
  if (stray === undefined) return undefined;
  if (mode.kind === 'operation') {
    const { noProjectScope, usage } = mode.cli;
    if (stray === CHAT_PROJECT_ID_ARG)
      return `--${stray} does not apply to ${noProjectScope ?? "this command: an operation's scope is its input."}\n${usage}`;
    return `--${stray} does not apply to this command.\n${usage}`;
  }
  const meant = (DID_YOU_MEAN[stray as CliFlag] ?? []).filter(flag => mode.flags.has(flag));
  const hint =
    meant.length === 0 ? '' : ` Did you mean ${meant.map(flag => `--${flag}`).join(' or ')}?`;
  return `Error: --${stray} does not apply to archon ${mode.path}.${hint}`;
}

/** What `archon workflow <subcommand>` prints when the CLI declares no such subcommand. */
export function unknownWorkflowSubcommand(
  subcommand: string | undefined,
  declarations?: Declarations
): string {
  const problem =
    subcommand === undefined
      ? 'Missing workflow subcommand'
      : `Unknown workflow subcommand: ${subcommand}`;
  return `${problem}\nAvailable: ${workflowSubcommands(declarations).join(', ')}`;
}

/**
 * The refusal of a `workflow` subcommand the CLI does not declare, before anything opens:
 * a removed or mistyped verb is reported as unknown, not as whatever reading config or the
 * project would have failed on first.
 */
function rejectUnknownWorkflowSubcommand(
  positionals: readonly string[],
  declarations: Declarations | undefined
): string | undefined {
  if (positionals[0] !== 'workflow') return undefined;
  const subcommand = positionals[1];
  if (subcommand !== undefined && workflowSubcommands(declarations).includes(subcommand))
    return undefined;
  return unknownWorkflowSubcommand(subcommand, declarations);
}

/** The refusal of an unknown `workflow` subcommand, or of a flag the command does not read. */
export function rejectFlags(
  positionals: readonly string[],
  values: Readonly<Record<string, unknown>>,
  declarations?: Declarations
): string | undefined {
  return (
    rejectUnknownWorkflowSubcommand(positionals, declarations) ??
    rejectUndeclaredFlag(positionals, values, declarations)
  );
}
