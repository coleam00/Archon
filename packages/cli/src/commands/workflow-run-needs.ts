/** What one run needs, read and worded for the CLI's views of it. */
import { attentionQueueSource } from '@archon/core/operations/attention-queue';
import { CLI_WORKFLOW_SURFACE, spellWorkflowCommand } from '@archon/workflows/deps';
import { waitedRunText } from '@archon/workflows/owner-elsewhere-text';
import { readRunNeeds, type RunNeeds } from '@archon/workflows/run-needs';
import { runNeedLines } from '@archon/workflows/run-needs-text';
import type { WorkflowRun } from '@archon/workflows/schemas/workflow-run';
import type { CliReaders } from '../utils/command-host';

/** What the CLI reads to say what a run needs. */
export type RunNeedsReaders = Pick<CliReaders, 'deps' | 'records'>;

/** What `run` needs, by attention's own read. */
export function runNeeds(host: RunNeedsReaders, run: WorkflowRun): Promise<RunNeeds> {
  return readRunNeeds(attentionQueueSource(host.deps.store, host.records.isolation), run);
}

/**
 * What `run` needs, under a head that names it or the run `watchedId` that waits for it: what a
 * wait and a follow end with. Undefined when it needs nothing.
 */
export async function waitedRunNeedsText(
  host: RunNeedsReaders,
  watchedId: string | null,
  run: WorkflowRun
): Promise<string | undefined> {
  const lines = runNeedLines(CLI_WORKFLOW_SURFACE, run, await runNeeds(host, run), {
    subRuns: 'always',
  });
  return lines.length === 0 ? undefined : waitedRunText(watchedId, run.id, lines);
}

/** The same for the run `runId`, read again: what it needed when the wait ended may be over. */
export async function waitedRunIdNeedsText(
  host: RunNeedsReaders,
  watchedId: string | null,
  runId: string
): Promise<string> {
  const run = await host.deps.store.getWorkflowRun(runId);
  const text = run === null ? undefined : await waitedRunNeedsText(host, watchedId, run);
  return (
    text ??
    `Run ${runId} needs nothing any more. See it: ${spellWorkflowCommand(CLI_WORKFLOW_SURFACE, `get ${runId}`)}`
  );
}
