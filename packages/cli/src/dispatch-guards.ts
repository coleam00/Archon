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
import {
  acceptedFlagsFor,
  DID_YOU_MEAN,
  type AcceptedFlagTable,
  workflowSubcommands,
} from './accepted-flags';
import type { CliFlag } from './args';

export const RUN_PROJECT_CONFLICT_FLAGS = ['folder', 'base-branch', 'dry-run'] as const;

/**
 * `workflow resume` and `workflow signal` continue an existing run: a signal continues the
 * run it recorded on in this process (`continueSignaledWait`). A continuation keeps its
 * model bindings and needs an execution-capable host.
 */
export function isContinueSubcommand(subcommand: string | undefined): boolean {
  return subcommand === 'resume' || subcommand === 'signal';
}

/** What a continuation keeps from the start of the run, for each `workflow run` flag it refuses. */
const KEPT_ON_CONTINUE = {
  model: 'the model bindings',
  input: 'the inputs',
  'input-file': 'the inputs',
  base: 'the base branch',
} as const;

/**
 * Rejects `workflow run` flags that a subcommand continuing an existing run would otherwise
 * ignore: the run keeps what it started with, so a silently dropped value would mislead.
 */
export function rejectRunFlagsOnContinue(
  subcommand: string | undefined,
  values: Partial<Record<keyof typeof KEPT_ON_CONTINUE, unknown>>
): string | undefined {
  if (!isContinueSubcommand(subcommand)) return undefined;
  for (const [flag, kept] of Object.entries(KEPT_ON_CONTINUE)) {
    if (values[flag as keyof typeof KEPT_ON_CONTINUE] !== undefined)
      return (
        `Error: --${flag} cannot be used when continuing an existing workflow run. ` +
        `The run keeps ${kept} it started with.`
      );
  }
  return undefined;
}

/**
 * Refuses the first flag, in argv order, that the command path does not read
 * (`ACCEPTED_FLAGS`), naming it and the related flags the path does read. A command the
 * declaration does not know is left to the unknown-command refusal.
 */
export function rejectUndeclaredFlag(
  positionals: readonly string[],
  values: Readonly<Record<string, unknown>>,
  table?: AcceptedFlagTable
): string | undefined {
  const accepted = acceptedFlagsFor(positionals, table);
  if (accepted === undefined) return undefined;
  const stray = Object.keys(values).find(
    flag => values[flag] !== undefined && !accepted.flags.has(flag)
  );
  if (stray === undefined) return undefined;
  const meant = (DID_YOU_MEAN[stray as CliFlag] ?? []).filter(flag => accepted.flags.has(flag));
  const hint =
    meant.length === 0 ? '' : ` Did you mean ${meant.map(flag => `--${flag}`).join(' or ')}?`;
  return `Error: --${stray} does not apply to archon ${accepted.path}.${hint}`;
}

/** What `archon workflow <subcommand>` prints when the table declares no such subcommand. */
export function unknownWorkflowSubcommand(
  subcommand: string | undefined,
  table?: AcceptedFlagTable
): string {
  const problem =
    subcommand === undefined
      ? 'Missing workflow subcommand'
      : `Unknown workflow subcommand: ${subcommand}`;
  return `${problem}\nAvailable: ${workflowSubcommands(table).join(', ')}`;
}

/**
 * The refusal of a `workflow` subcommand the table does not declare, before anything opens:
 * a removed or mistyped verb is reported as unknown, not as whatever reading config or the
 * project would have failed on first.
 */
function rejectUnknownWorkflowSubcommand(
  positionals: readonly string[],
  table: AcceptedFlagTable | undefined
): string | undefined {
  if (positionals[0] !== 'workflow') return undefined;
  const subcommand = positionals[1];
  if (subcommand !== undefined && workflowSubcommands(table).includes(subcommand)) return undefined;
  return unknownWorkflowSubcommand(subcommand, table);
}

/**
 * The refusal of an unknown `workflow` subcommand, or of a flag the command does not read. A
 * continuation's run flags are refused before other flags, with what the run keeps instead.
 */
export function rejectFlags(
  positionals: readonly string[],
  values: Readonly<Record<string, unknown>>,
  table?: AcceptedFlagTable
): string | undefined {
  const continuation = positionals[0] === 'workflow' ? positionals[1] : undefined;
  return (
    rejectUnknownWorkflowSubcommand(positionals, table) ??
    rejectRunFlagsOnContinue(continuation, values) ??
    rejectUndeclaredFlag(positionals, values, table)
  );
}
