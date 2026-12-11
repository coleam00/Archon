/**
 * The CLI as a conformance surface over any operation table: each input goes in as
 * `--data-file` on the command's own argv, through the CLI's parse, dispatch and flag check,
 * and the outcome is read back from stdout and the exit code (0, or 2 for a refusal), as a
 * script would read them.
 */
import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { OperationTable } from '@archon/core/operations/operation';
import type {
  OperationSurface,
  SurfaceOutcome,
} from '@archon/core/operations/operation.conformance';
import { runOperationCommand, type OperationCommandDeps } from '../commands/operator-operations';
import type { CliOperations, Declarations } from '../routes/operator-operations';
import { captureCli } from './command';

/**
 * `table`'s operations through the CLI, routed by `declarations` as the CLI that serves them
 * routes them (the shipped CLI's for the operator table), and run over `deps`. `track` owns
 * the input files' temp directories.
 */
export function cliSurface<T extends OperationTable>(
  table: T,
  declarations: Declarations,
  deps: OperationCommandDeps<T>,
  track: (path: string) => string
): OperationSurface<keyof T & string> {
  const operations: CliOperations = {
    declarations,
    run: (route, name) => runOperationCommand(table, deps, name, route.values, route.json),
  };
  return {
    call: async (name, input) => {
      const dir = track(await mkdtemp(join(tmpdir(), 'archon-operation-cli-')));
      const file = join(dir, 'input.json');
      await writeFile(file, JSON.stringify(input));
      const argv = [...table[name].cli.command, '--data-file', file, '--json', '--cwd', dir];
      const { status, stdout, stderr } = await captureCli(argv, {}, {}, operations);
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
          `refusal ${outcome.refusal?.code} exited ${String(status)}: ${stdout}${stderr}`
        );
      return outcome;
    },
  };
}
