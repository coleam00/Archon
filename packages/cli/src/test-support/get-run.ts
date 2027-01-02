/** `archon workflow get` over a test's workflow host, as its route runs it. */
import type { WorkflowHost } from '@archon/core/workflows/host-store';
import { runGetOperationEntries } from '@archon/core/operations/run-get-operation';
import { runReader } from '@archon/core/workflows/run-read';
import { runOperationCommand } from '../commands/operator-operations';
import { keptRunReader, runGetHost, runGetText, writeRunEvents } from '../commands/workflow-get';
import { CommandRefused } from '../utils/print-refusal';
import { writeJsonLine } from '../utils/stdout';

interface GetOptions {
  json?: boolean;
  verbose?: boolean;
  throughput?: boolean;
  /** `--events`. */
  events?: boolean;
  /** Where a short id is looked up. Without it the id is read as given, as a full one is. */
  cwd?: string;
}

/**
 * Run the command and give its exit code. Its text goes to `console.log` a line at a time, so a
 * test can look for one. A failure is printed with `json`, as the CLI's error handler prints it,
 * and thrown without; a refusal the command throws is thrown either way (`answered`).
 */
export async function getRun(
  host: WorkflowHost,
  run: string,
  { json, verbose, throughput, events, cwd }: GetOptions = {}
): Promise<number> {
  const reads = keptRunReader(runReader({ store: host.deps.store, ...host.records }));
  const print = console.log;
  console.log = (text: unknown): void => {
    for (const line of String(text).split('\n')) print(line);
  };
  try {
    if (events && json && (await writeRunEvents(host, run, cwd ?? process.cwd()))) return 0;
    const { input, ...part } = runGetHost(host, cwd ?? process.cwd(), reads);
    return await runOperationCommand(
      runGetOperationEntries,
      { runGet: runGetText(host, reads) },
      { runReads: reads, store: host.deps.store },
      'runGet',
      { run, verbose, throughput },
      json,
      process.env,
      { runGet: cwd === undefined ? part : { ...part, input } },
      cwd
    );
  } catch (error) {
    if (!json || error instanceof CommandRefused) throw error;
    await writeJsonLine({ ok: false, error: (error as Error).message });
    return 1;
  } finally {
    console.log = print;
  }
}
