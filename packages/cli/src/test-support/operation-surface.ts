/**
 * The CLI as a conformance surface over any operation table: each input goes in as the
 * command's own argv through `runCli` (its parse, accepted flags, dispatch and argv guard), and
 * the outcome is read back from stdout and the exit code (0, or 2 for a refusal), as a script
 * would read them. An input its flags cannot carry (an empty one, a key the command declares no
 * flag for, a `false`, a nested value, or one without the flag that selects the operation) goes
 * in as `--data-file`.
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

/** `input` as the command's flags, or undefined when its flags cannot carry it. */
function inputFlags(cli: CliAddress, input: Record<string, unknown>): string[] | undefined {
  if (cli.selectedBy !== undefined && !(cli.selectedBy in input)) return undefined;
  const declared: readonly string[] = Object.keys(cli.input);
  const flags: string[] = [];
  for (const [key, value] of Object.entries(input)) {
    if (!declared.includes(key)) return undefined;
    if (typeof value === 'string') flags.push(`--${key}`, value);
    else if (value === true) flags.push(`--${key}`);
    else if (Array.isArray(value) && value.every(item => typeof item === 'string'))
      for (const item of value) flags.push(`--${key}`, item);
    else return undefined;
  }
  return flags.length > 0 ? flags : undefined;
}

/**
 * `table`'s operations through the CLI, run over `deps` (so a fixture that swaps one of them
 * reaches the command); `track` owns the temp directories. The CLI's home is the suite's
 * `ARCHON_HOME`, so the command reads the install the suite opened.
 */
export function cliSurface<T extends OperationTable>(
  table: T,
  deps: OperationCommandDeps<T>,
  track: (path: string) => string
): OperationSurface<keyof T & string> {
  const served: CliOperations<T> = {
    declarations: table,
    run: (route, name) => runOperationCommand(table, deps, name, route.values, route.json),
  };
  return {
    call: async (name, input) => {
      const cwd = track(await mkdtemp(join(tmpdir(), 'archon-operation-cli-')));
      let flags = inputFlags(table[name].cli, input);
      if (flags === undefined) {
        const file = join(cwd, 'input.json');
        await writeFile(file, JSON.stringify(input));
        flags = ['--data-file', file];
      }
      const { status, stdout, stderr } = await captureCli(
        [...table[name].cli.command, ...flags, '--json', '--cwd', cwd],
        { ARCHON_HOME: process.env.ARCHON_HOME },
        {},
        served as CliOperations
      );
      const printed = JSON.parse(stdout) as { ok: unknown } & Record<string, unknown>;
      if (printed.ok === true) {
        if (status !== 0) throw new Error(`ok with exit ${String(status)}: ${stderr}`);
        const { ok: _ok, ...result } = printed;
        return { ok: true, result };
      }
      if (printed.ok !== false) throw new Error(`ok is neither true nor false: ${stdout}`);
      const outcome = printed as unknown as Extract<SurfaceOutcome, { ok: false }>;
      // The CLI's contract for every refusal, stated here rather than read from the CLI.
      if (status !== 2)
        throw new Error(
          `refusal ${String(outcome.refusal?.code)} exited ${String(status)}: ${stdout}${stderr}`
        );
      return outcome;
    },
  };
}
