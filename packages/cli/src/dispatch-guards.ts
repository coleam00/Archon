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
  CREDENTIAL_COMMANDS,
  DID_YOU_MEAN,
  NO_JSON_REASONS,
  REPLACED_FLAGS,
  UNADVERTISED_PATHS,
  WORD_HINTS,
  declaredCommand,
  hasOwnDocument,
  modeOf,
  openToDryRun,
} from './accepted-flags';
import type { CliFlag } from './args';
import type { CallerRefusal } from './help-table/command-refusals';
import {
  type Declarations,
  operationFlags,
  operationUsage,
  secretInput,
} from './routes/operator-operations';

/**
 * Refuses the first flag, in argv order, that the mode argv selects does not read (`modeOf`).
 * A command mode names its path and the related flags it does read, or why it has no `--json`;
 * an operation names the command that replaced the flag, or shows its usage, and says why the
 * chat project scope does not apply to it. Words that name no command are left to `rejectWords`.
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
    const replacement = REPLACED_FLAGS[mode.path]?.[stray as CliFlag];
    if (replacement !== undefined)
      return `--${stray} does not apply to archon ${mode.path} any more. Use: ${replacement}`;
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
 * after a command that has no subcommands are its own positionals, which `rejectSurplusWord`
 * counts.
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

/** What to do about a credential typed as a word, which its refusal does not repeat. */
const REPLACE_CREDENTIAL =
  'If you typed a credential, replace it: a command line can end up in a log.';

/**
 * Refuses the first word past those the mode argv selects reads (`CommandMode.reads`), which the
 * command would otherwise ignore. It counts from the mode, not from the declared path:
 * `isolation cleanup schedule install --days 3` runs the two-word `isolation cleanup`.
 */
function rejectSurplusWord(
  positionals: readonly string[],
  values: Readonly<Record<string, unknown>>,
  declarations?: Declarations
): string | undefined {
  const mode = modeOf(positionals, values, declarations);
  const word = mode === undefined ? undefined : positionals[mode.reads];
  if (mode === undefined || word === undefined) return undefined;
  if (mode.kind === 'operation') {
    // Beside a secret, the word is most likely the secret itself.
    const secret = secretInput(mode.cli);
    const refusal =
      secret === undefined
        ? `'${word}' does not apply to this command.`
        : `The ${secret.key} is read from standard input, never from an argument. ${REPLACE_CREDENTIAL}`;
    return `${refusal}\n${operationUsage(mode.cli)}`;
  }
  const command = hasOwnDocument(mode.path) ? positionals.slice(0, 2).join(' ') : mode.path;
  const takesCredential = CREDENTIAL_COMMANDS[mode.path];
  if (takesCredential !== undefined)
    return (
      `Error: archon ${command} does not take that many words. The extra one is not repeated here, as it may be a credential. ` +
      `${takesCredential} ${REPLACE_CREDENTIAL}`
    );
  const hint = WORD_HINTS[mode.path];
  return `Error: '${word}' does not apply to archon ${command}.${hint === undefined ? '' : ` ${hint}`}`;
}

/**
 * The refusal of words that name no command, or of a flag or a word the command does not read.
 * Flags come before the surplus word, because they select the mode whose words are counted.
 */
export function rejectFlags(
  positionals: readonly string[],
  values: Readonly<Record<string, unknown>>,
  declarations?: Declarations
): string | undefined {
  return (
    rejectWords(positionals, values, declarations) ??
    rejectUndeclaredFlag(positionals, values, declarations) ??
    rejectSurplusWord(positionals, values, declarations)
  );
}

/**
 * Detect a request for version output. Treats `--version`, `-V`, and the
 * single-dash typo `-version` as version flags anywhere in argv. `-v` keeps
 * its role as the short alias for `--verbose`, except when used alone — then
 * it falls back to version output to match the convention used by node, npm,
 * bun, and most other CLIs.
 */
export function isVersionRequest(args: readonly string[]): boolean {
  if (args.length === 1 && args[0] === '-v') return true;
  return args.some(arg => arg === '--version' || arg === '-V' || arg === '-version');
}

/**
 * The refusal of a version request (`isVersionRequest`). It never reaches the parser or the flag
 * check, so the one flag it reads is checked here as `archon version` checks it.
 */
export function rejectVersionFlags(args: readonly string[]): string | undefined {
  return args.includes('--json') ? rejectFlags(['version'], { json: true }) : undefined;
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
