/**
 * The CLI as a conformance surface over any operation table: each input goes in as the public
 * command a person or script types, through the CLI's own parse, dispatch, project gate and
 * argv check, to the operation over the deps given, and the outcome is read back from stdout
 * and the exit code, as a script would read them: 2 for a refusal, and for a result the code
 * the operation's text gives it (`OperationText.exitCode`), else 0. An input the
 * command's flags cannot spell (a key it does not take, a value no flag carries, such as a
 * fraction for a whole-number flag, no flag selecting the operation, or an input the CLI
 * answers with its usage: one that leaves a key out, or an empty one the operation refuses)
 * goes in as `--data-file`, after the operation's mode flag.
 */
import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  parseOperationInput,
  type CliAddress,
  type OperationTable,
  type ResultOf,
} from '@archon/core/operations/operation';
import type {
  OperationSurface,
  SurfaceOutcome,
} from '@archon/core/operations/operation.conformance';
import { inputFlagName } from '../args';
import {
  runOperationCommand,
  type OperationCommandDeps,
  type OperationTexts,
} from '../commands/operator-operations';
import type { CliOperations } from '../routes/operator-operations';
import { captureCli } from './command';

type Word = string | number;
const isWord = (value: unknown): value is Word =>
  typeof value === 'string' || typeof value === 'number';

/** `value` as the flags of `key`, or undefined when no flag carries it. */
function flagsOf(key: string, value: unknown): string[] | undefined {
  if (value === true) return [`--${key}`];
  if (isWord(value)) return [`--${key}=${String(value)}`];
  if (Array.isArray(value) && value.every(isWord))
    return value.map(item => `--${key}=${String(item)}`);
  return undefined;
}

/** The inputs `cli` takes as the words after its command, and those its flags carry. */
function splitWords(
  { words = [] }: CliAddress,
  input: Record<string, unknown>
): { words: string[]; flagged: Record<string, unknown> } {
  const given = words.map(key => input[key]);
  const end = given.findIndex(value => typeof value !== 'string');
  const typed = end === -1 ? words : words.slice(0, end);
  return {
    words: typed.map(key => String(input[key])),
    flagged: Object.fromEntries(
      Object.entries(input).filter(([key]) => !(typed as readonly string[]).includes(key))
    ),
  };
}

/**
 * The argv that spells `input` for `cli`: its mode flag, then each key as its flags, spelled
 * as the CLI spells them (`--include-closed=...`); or undefined when a flag cannot carry it, or no
 * flag would select the operation.
 */
function spelled(cli: CliAddress, input: Record<string, unknown>): string[] | undefined {
  if (cli.selectedBy !== undefined && input[cli.selectedBy] === undefined) return undefined;
  const argv: string[] = [...cli.command];
  if (cli.modeFlag !== undefined) argv.push(`--${cli.modeFlag.flag}`);
  const { words, flagged } = splitWords(cli, input);
  argv.push(...words);
  for (const key of Object.keys(flagged)) {
    if (input[key] === undefined) continue;
    const flag = cli.input[key];
    // An integer flag carries only a whole number; the CLI refuses any other text as a flag
    // error before the operation runs, so the schema's refusal of it is reached by --data-file.
    const carried = flag?.kind !== 'integer' || Number.isSafeInteger(input[key]);
    const flags =
      flag !== undefined && carried ? flagsOf(inputFlagName(key, flag), input[key]) : undefined;
    if (flags === undefined) return undefined;
    argv.push(...flags);
  }
  return argv;
}

/**
 * `table`'s operations through the CLI's dispatch over `deps`, against the install in `home`;
 * `track` owns the input files' temp directories. `texts` are the operations' CLI texts, which
 * give a result's exit code. An operation in `own` runs as given there in place of over `deps`:
 * one whose CLI part can change the answer runs as the CLI itself runs it.
 */
export function cliSurface<T extends OperationTable>(
  table: T,
  deps: OperationCommandDeps<T>,
  home: string,
  track: (path: string) => string,
  texts: OperationTexts<T> = {},
  own: { readonly [N in keyof T]?: CliOperations<T>['run'] } = {}
): OperationSurface<keyof T & string> {
  const operations: CliOperations<T> = {
    declarations: table,
    run: (route, name) =>
      own[name]?.(route, name) ??
      runOperationCommand(table, deps, name, route.values, route.json, process.env, texts),
  };
  /**
   * Settles when the last call made has. Calls take turns because each one captures the
   * process's console and environment, and a test the runner stopped leaves its call running
   * into the next test.
   */
  let last: Promise<unknown> = Promise.resolve();
  const inTurn = (run: () => Promise<SurfaceOutcome>): Promise<SurfaceOutcome> => {
    const turn = last.then(run, run);
    last = turn;
    return turn;
  };
  /** `input` to operation `name`, as the operator, naming itself with `--as` when `as` is given. */
  const call = async (
    name: keyof T & string,
    input: Record<string, unknown>,
    as?: string
  ): Promise<SurfaceOutcome> => {
    const { cli } = table[name];
    const parsed = parseOperationInput(table[name], input);
    const answeredWithUsage =
      !parsed.ok && (parsed.missing.length > 0 || Object.keys(input).length === 0);
    let argv = answeredWithUsage ? undefined : spelled(cli, input);
    if (argv === undefined) {
      const file = join(
        track(await mkdtemp(join(tmpdir(), 'archon-operation-cli-'))),
        'input.json'
      );
      await writeFile(file, JSON.stringify(input));
      const mode = cli.modeFlag === undefined ? [] : [`--${cli.modeFlag.flag}`];
      argv = [...cli.command, ...mode, '--data-file', file];
    }
    const { status, stdout, stderr } = await captureCli(
      [...argv, ...(as === undefined ? [] : ['--as', as]), '--json', '--cwd', home],
      { ARCHON_HOME: home },
      {},
      operations
    );
    let printed: { ok: unknown } & Record<string, unknown>;
    try {
      printed = JSON.parse(stdout) as typeof printed;
    } catch {
      throw new Error(`${argv.join(' ')} exited ${String(status)}: ${stdout}${stderr}`);
    }
    if (printed.ok === true) {
      const { ok: _ok, ...result } = printed;
      // The printed result is the operation's own, read back from the wire.
      const exit = texts[name]?.exitCode?.(result as ResultOf<T[typeof name]>) ?? 0;
      if (status !== exit)
        throw new Error(`ok with exit ${String(status)}, not ${String(exit)}: ${stderr}`);
      return { ok: true, result };
    }
    if (printed.ok !== false || !('refusal' in printed))
      throw new Error(`${argv.join(' ')} exited ${String(status)}: ${stdout}${stderr}`);
    const outcome = printed as unknown as Extract<SurfaceOutcome, { ok: false }>;
    // The CLI's contract for every refusal, stated here rather than read from the CLI.
    if (status !== 2)
      throw new Error(`refusal ${outcome.refusal.code} exited ${String(status)}: ${stderr}`);
    return outcome;
  };
  return {
    call: (name, input) => inTurn(() => call(name, input)),
    callNamed: (declared, name, input) => inTurn(() => call(name, input, declared)),
  };
}
