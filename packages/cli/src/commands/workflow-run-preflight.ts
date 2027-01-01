import type { CliReaders } from '../utils/command-host';
import { formatDeprecationNotice } from '@archon/workflows/deprecation';
import { resolveContinuationWorkflow } from '@archon/workflows/run-source';
import type {
  WorkflowDefinition,
  WorkflowSource,
  WorkflowWithSource,
} from '@archon/workflows/schemas/workflow';
import { getLog } from './workflow-shared';

/**
 * Print a workflow's parse warnings (keys the engine silently drops) to stderr.
 *
 * stderr rather than stdout so `--json` callers keep a parseable payload while
 * still being told; `console.warn` rather than the logger because `--json` sets
 * the log level to silent, which is exactly the case this has to survive.
 */
export function emitParseWarnings(
  parseWarnings: readonly string[] | undefined,
  workflowName: string
): void {
  if (!parseWarnings || parseWarnings.length === 0) return;
  console.warn(`Warning: '${workflowName}' declares keys the engine ignores:`);
  for (const warning of parseWarnings) {
    console.warn(`  - ${warning}`);
  }
}

/**
 * Print the parse warnings and the removal notice of the definition a queued or admitted start
 * froze, the ones its run records. Read from the start's launch: a queued start has no run row
 * yet, and an admitted run's own process may not have written its events.
 *
 * The start is already recorded, so a read that fails is reported and does not fail the command.
 */
export async function printStartWarnings(host: CliReaders, requestId: string): Promise<void> {
  try {
    const request = await host.deps.store.getResourceStartRequest(requestId);
    if (!request) throw new Error(`Start '${requestId}' has no recorded launch.`);
    const { run, execution } = request.launch;
    const frozen = await resolveContinuationWorkflow(
      host.deps,
      // Retention removes only an ended run's files, and this start was just made.
      { ...run, files_retired_at: null },
      execution.cwd
    );
    if (!frozen) throw new Error(`Start '${requestId}' has no frozen workflow source.`);
    emitParseWarnings(frozen.parseWarnings, frozen.workflow.name);
    emitDeprecationNotice(frozen.workflow);
  } catch (error) {
    getLog().warn({ err: error as Error, requestId }, 'cli.start_warnings_read_failed');
    console.warn(
      `Warning: could not check the workflow of run ${requestId} for ignored keys and a removal notice: ${(error as Error).message}`
    );
  }
}

/**
 * Print a deprecated workflow's removal notice (#2781) to stderr.
 *
 * Same channel as emitParseWarnings: stderr keeps `--json` stdout parseable,
 * and `console.warn` survives `--json`'s log silencing. Not gated on --quiet —
 * a user driving runs programmatically still has to learn the default they
 * picked is scheduled for removal.
 */
export function emitDeprecationNotice(
  workflow: Pick<WorkflowDefinition, 'name' | 'deprecated'>
): void {
  const notice = formatDeprecationNotice(workflow);
  if (notice) console.warn(notice);
}

export function countWorkflowSources(
  workflows: readonly WorkflowWithSource[]
): Record<WorkflowSource, number> {
  return workflows.reduce<Record<WorkflowSource, number>>(
    (counts, entry) => {
      counts[entry.source] += 1;
      return counts;
    },
    { bundled: 0, global: 0, project: 0, installed: 0 }
  );
}
