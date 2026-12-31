/**
 * Pure pre-dispatch argv guards for the CLI.
 *
 * These checks run before any command dispatch and perform no I/O, so they are
 * extracted here — free of the module-load side effects cli.ts carries (env
 * loading, provider registration, `main()` invocation) — so tests can pin
 * their messages in-process instead of paying a full interpreter startup per
 * case. Each guard returns the error message to print before exiting 1, or
 * undefined when the invocation is allowed; `rejectInDryRun`, which refuses by
 * who calls, returns a refusal instead.
 */
import { CHAT_PROJECT_ID_ARG } from '@archon/paths/workflow-scope';
import { kebab } from '@archon/core/operations/operation-names';
import { operatorDeclarations } from '@archon/core/operations/operator-declarations';
import {
  DID_YOU_MEAN,
  NO_JSON_REASONS,
  UNADVERTISED_PATHS,
  declaredCommand,
  hasOwnDocument,
  modeOf,
  openToDryRun,
} from './accepted-flags';
import type { CliFlag } from './args';
import type { CallerRefusal } from './help-table/command-refusals';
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
 * usage, and says why the chat project scope does not apply to it. Words that name no command
 * are left to `rejectWords`.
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
    const goesWith = selectingFlagHint(stray, mode.path, declarations);
    return `--${stray} does not apply to this command.${goesWith === '' ? `\n${usage}` : goesWith}`;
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
 * Where an operation beside the mode argv selected on `path` reads `stray`, the flag that selects it and its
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

/** The words a refusal at `path` offers, and the help that explains them. */
export function availableWords(path: readonly string[], declarations?: Declarations): string {
  const words = declaredCommand(path, declarations).next.filter(
    word => !UNADVERTISED_PATHS.includes([...path, word].join(' '))
  );
  return `Available: ${words.join(', ')}\nSee: ${['archon', ...path, '--help'].join(' ')}`;
}

/**
 * The refusal of `word` after the declared words `path`, or of a missing word there: the one
 * text every command refuses a mistyped subcommand with.
 */
export function wordRefusal(
  path: readonly string[],
  word: string | undefined,
  declarations?: Declarations
): string {
  const kind = path.length === 0 ? 'command' : `${path.join(' ')} subcommand`;
  const problem = word === undefined ? `Missing ${kind}` : `Unknown ${kind}: ${word}`;
  return `${problem}\n${availableWords(path, declarations)}`;
}

/**
 * Refuses words that name no declared command, at any depth and before anything opens: a
 * mistyped word is reported as unknown wherever it is typed, not as the project gate's refusal,
 * and with `--help` too, so asking for the help of a command never says that it exists. Words
 * after a command that has no subcommands are its own positionals.
 */
export function rejectWords(
  positionals: readonly string[],
  values: Readonly<Record<string, unknown>>,
  declarations?: Declarations
): string | undefined {
  // `archon help <words>` is `archon <words> --help`.
  const helpCommand = positionals[0] === 'help';
  const words = helpCommand ? positionals.slice(1) : positionals;
  const helpAsked = helpCommand || values.help === true;
  // They answer an unknown word in the JSON document they always print, with the same text.
  if (hasOwnDocument(words[0]) && !helpAsked) return undefined;
  const { path, runs, next } = declaredCommand(words, declarations);
  if (next.length === 0) return undefined;
  const word = words[path.length];
  if (word === undefined && (runs || helpAsked)) return undefined;
  return wordRefusal(path, word, declarations);
}

/**
 * The refusal of words that name no command, or of a flag the command does not read. A
 * continuation's run flags are refused before other flags, with what the run keeps instead.
 */
export function rejectFlags(
  positionals: readonly string[],
  values: Readonly<Record<string, unknown>>,
  declarations?: Declarations
): string | undefined {
  const continuation = positionals[0] === 'workflow' ? positionals[1] : undefined;
  return (
    rejectWords(positionals, values, declarations) ??
    rejectRunFlagsOnContinue(continuation, values) ??
    rejectUndeclaredFlag(positionals, values, declarations)
  );
}

/**
 * Refuses, for a call made by code that a dry run or a fixture executes, a command that can
 * change the install (`openToDryRun`).
 */
export function rejectInDryRun(
  positionals: readonly string[],
  values: Readonly<Record<string, unknown>>,
  declarations?: Declarations
): CallerRefusal | undefined {
  const mode = modeOf(positionals, values, declarations);
  if (mode !== undefined && openToDryRun(mode)) return undefined;
  return {
    code: 'dry_run',
    message:
      `archon ${mode?.path ?? positionals.join(' ')} does not work in a dry run, so nothing was changed. ` +
      'The call comes from code that a dry run or a fixture executes, and this command can change the install. ' +
      'To test the steps after it, stub the node that calls it.',
  };
}
