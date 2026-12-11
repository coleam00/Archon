/**
 * The CLI as a conformance surface over any operation table: each input goes in as
 * `--data-file`, and the outcome is read back from stdout and the exit code (0, or 2 for a
 * refusal), as a script would read them.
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
import { captureCommand } from './command';

/** `table`'s operations through the CLI; `track` owns the input files' temp directories. */
export function cliSurface<T extends OperationTable>(
  table: T,
  deps: OperationCommandDeps<T>,
  track: (path: string) => string
): OperationSurface<keyof T & string> {
  return {
    call: async (name, input) => {
      const file = join(
        track(await mkdtemp(join(tmpdir(), 'archon-operation-cli-'))),
        'input.json'
      );
      await writeFile(file, JSON.stringify(input));
      const { status, stdout, stderr } = await captureCommand({}, () =>
        runOperationCommand(table, deps, name, { 'data-file': file }, true)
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
        throw new Error(`refusal ${outcome.refusal.code} exited ${String(status)}: ${stderr}`);
      return outcome;
    },
  };
}
