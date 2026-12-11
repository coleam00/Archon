/**
 * The CLI as a conformance surface over any operation table: each input goes in as the public
 * command a person or script types, through the CLI's own parse, dispatch, project gate and
 * argv check, to the operation over the deps given, and the outcome is read back from stdout
 * and the exit code (0, or 2 for a refusal), as a script would read them. An input the
 * command's flags cannot spell (a key it does not take, a value no flag carries, or no flag
 * selecting the operation) goes in as `--data-file`.
 */
import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { CliAddress, OperationTable } from '@archon/core/operations/operation';
import type {
  OperationSurface,
  SurfaceOutcome,
} from '@archon/core/operations/operation.conformance';
import { runOperationCommand, type OperationCommandDeps } from '../commands/operator-operations';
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

/**
 * The argv that spells `input` for `cli`: its positional keys as words while each is given
 * (and does not read as a flag), the rest as `--key=value` flags; or undefined when a flag
 * cannot carry it, or no flag would select the operation.
 */
function spelled(cli: CliAddress, input: Record<string, unknown>): string[] | undefined {
  if (cli.selectedBy !== undefined && input[cli.selectedBy] === undefined) return undefined;
  const argv: string[] = [...cli.command];
  const rest = new Set(Object.keys(input));
  for (const key of cli.positionals ?? []) {
    const value = input[key];
    if (!isWord(value) || String(value).startsWith('-')) break;
    argv.push(String(value));
    rest.delete(key);
  }
  for (const key of rest) {
    const flags = key in cli.input ? flagsOf(key, input[key]) : undefined;
    if (flags === undefined) return undefined;
    argv.push(...flags);
  }
  return argv;
}

/**
 * `table`'s operations through the CLI's dispatch over `deps`, against the install in `home`;
 * `track` owns the input files' temp directories.
 */
export function cliSurface<T extends OperationTable>(
  table: T,
  deps: OperationCommandDeps<T>,
  home: string,
  track: (path: string) => string
): OperationSurface<keyof T & string> {
  const operations: CliOperations<T> = {
    declarations: table,
    run: (route, name) => runOperationCommand(table, deps, name, route.values, route.json),
  };
  return {
    call: async (name, input) => {
      const { cli } = table[name];
      let argv = spelled(cli, input);
      if (argv === undefined) {
        const file = join(
          track(await mkdtemp(join(tmpdir(), 'archon-operation-cli-'))),
          'input.json'
        );
        await writeFile(file, JSON.stringify(input));
        argv = [...cli.command, '--data-file', file];
      }
      const { status, stdout, stderr } = await captureCli(
        [...argv, '--json', '--cwd', home],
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
        if (status !== 0) throw new Error(`ok with exit ${String(status)}: ${stderr}`);
        const { ok: _ok, ...result } = printed;
        return { ok: true, result };
      }
      if (printed.ok !== false || !('refusal' in printed))
        throw new Error(`${argv.join(' ')} exited ${String(status)}: ${stdout}${stderr}`);
      const outcome = printed as unknown as Extract<SurfaceOutcome, { ok: false }>;
      // The CLI's contract for every refusal, stated here rather than read from the CLI.
      if (status !== 2)
        throw new Error(`refusal ${outcome.refusal.code} exited ${String(status)}: ${stderr}`);
      return outcome;
    },
  };
}
