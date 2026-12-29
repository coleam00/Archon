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
import { kebab } from '@archon/core/operations/operation-names';
import { operatorDeclarations } from '@archon/core/operations/operator-declarations';
import {
  DID_YOU_MEAN,
  NO_JSON_REASONS,
  commandWords,
  modeOf,
  workflowSubcommands,
} from './accepted-flags';
import type { CliFlag } from './args';
import { type Declarations, operationFlags, operationUsage } from './routes/operator-operations';

/**
 * `workflow signal` continues an existing run in this process: the run it recorded on
 * (`continueSignaledWait`). A continuation keeps its model bindings and needs an
 * execution-capable host. `workflow resume` continues its run in a detached
 * `workflow run --internal-resume-run` owner, so it is not one.
 */
export function isContinueSubcommand(subcommand: string | undefined): boolean {
  return subcommand === 'signal';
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
 * Refuses the first flag, in argv order, that the mode argv selects does not read (`modeOf`).
 * A command mode names its path and the related flags it does read, or why it has no `--json`;
 * an operation shows its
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
    const { noProjectScope } = mode.cli;
    const usage = operationUsage(mode.cli);
    if (stray === CHAT_PROJECT_ID_ARG)
      return `--${stray} does not apply to ${noProjectScope ?? "this command: an operation's scope is its input."}\n${usage}`;
    return `--${stray} does not apply to this command.\n${usage}`;
  }
  const refusal = `Error: --${stray} does not apply to archon ${mode.path}.`;
  if (stray === 'json')
    return `${refusal} ${NO_JSON_REASONS[mode.path] ?? 'It has no JSON output.'}`;
  const meant = (DID_YOU_MEAN[stray as CliFlag] ?? []).filter(flag => mode.flags.has(flag));
  const hint =
    meant.length === 0 ? '' : ` Did you mean ${meant.map(flag => `--${flag}`).join(' or ')}?`;
  return `${refusal}${hint}${selectingFlagHint(stray, mode.path, declarations)}`;
}

/**
 * Where an operation beside command mode `path` reads `stray`, the flag that selects it and its
 * usage: `workflow runs --failed` without the `--since` it goes with.
 */
function selectingFlagHint(
  stray: string,
  path: string,
  declarations: Declarations = operatorDeclarations
): string {
  const found = Object.values(declarations).find(
    ({ cli }) =>
      cli.selectedBy !== undefined &&
      cli.command.join(' ') === path &&
      operationFlags(cli).includes(stray)
  );
  if (found?.cli.selectedBy === undefined) return '';
  return ` It goes with --${kebab(found.cli.selectedBy)}.\n${operationUsage(found.cli)}`;
}

/** What `archon <command>` prints when the CLI declares no such command. */
export function unknownCommand(command: string | undefined): string {
  return command === undefined ? 'Missing command' : `Unknown command: ${command}`;
}

/**
 * The refusal of a command the CLI does not declare, before anything opens: a mistyped word
 * is reported as unknown wherever it is typed, not as the project gate's refusal.
 */
function rejectUnknownCommand(
  positionals: readonly string[],
  declarations: Declarations | undefined
): string | undefined {
  const command = positionals[0];
  if (command !== undefined && commandWords(declarations).has(command)) return undefined;
  return unknownCommand(command);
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

/**
 * The refusal of an unknown command or `workflow` subcommand, or of a flag the command does not read. A
 * continuation's run flags are refused before other flags, with what the run keeps instead.
 */
export function rejectFlags(
  positionals: readonly string[],
  values: Readonly<Record<string, unknown>>,
  declarations?: Declarations
): string | undefined {
  const continuation = positionals[0] === 'workflow' ? positionals[1] : undefined;
  return (
    rejectUnknownCommand(positionals, declarations) ??
    rejectUnknownWorkflowSubcommand(positionals, declarations) ??
    rejectRunFlagsOnContinue(continuation, values) ??
    rejectUndeclaredFlag(positionals, values, declarations)
  );
}
