/**
 * The parts of `workflow abandon` that act on one run: the operation, its `--json` value and
 * its human lines. The run-id and `--item` forms share them, so both handle a run, and a
 * live owner, the same way.
 */
import { CLI_WORKFLOW_SURFACE, spellResumeRunCommand } from '@archon/workflows/deps';
import type { WorkflowHost } from '@archon/core/workflows/host-store';
import {
  describeAbandonOwner,
  describeReleasedWorktrees,
  restartCommandFor,
} from '@archon/core/operations/workflow-operations';

export type AbandonResult = Awaited<ReturnType<WorkflowHost['operations']['abandonWorkflow']>>;

export function abandonOneRun(host: WorkflowHost, runId: string): Promise<AbandonResult> {
  return host.operations.abandonWorkflow(runId, { kind: 'operator' });
}

export function printAbandonResult(
  runId: string,
  {
    run,
    cascadeFailures,
    cleanupWarnings,
    releasedWorktrees,
    blockedParentRunId,
    owner,
  }: AbandonResult
): void {
  for (const line of describeAbandonOwner(owner)) console.log(line);
  console.log(`Abandoned workflow run: ${runId}`);
  console.log(`Workflow: ${run.workflow_name}`);
  for (const line of describeReleasedWorktrees(releasedWorktrees)) console.log(line);
  const restart = restartCommandFor(run);
  if (restart)
    console.log(`Start it again from its record, without its completed nodes, with: ${restart}`);
  for (const warning of cleanupWarnings ?? []) console.log(`Warning: ${warning}`);
  for (const line of runTreeCancellationWarnings(cascadeFailures, blockedParentRunId))
    console.log(line);
}

/** What a stop that cancelled a run's tree warns of: sub-runs left running, a parent left paused. */
export function runTreeCancellationWarnings(
  cascadeFailures: number,
  blockedParentRunId: string | null
): string[] {
  return [
    ...(cascadeFailures > 0
      ? [
          `Warning: ${String(cascadeFailures)} sub-run(s) could not be cancelled and may still be running — check \`archon workflow status\`.`,
        ]
      : []),
    ...(blockedParentRunId
      ? [
          `Warning: parent run ${blockedParentRunId} was blocked on this sub-run and stays paused.`,
          `  Resume it so it reads this sub-run's outcome (${spellResumeRunCommand(CLI_WORKFLOW_SURFACE, blockedParentRunId)}) or abandon it too.`,
        ]
      : []),
  ];
}

export function formatAbandonResult(
  runId: string,
  {
    run,
    cascadeFailures,
    cleanupWarnings,
    releasedWorktrees,
    blockedParentRunId,
    owner,
  }: AbandonResult
) {
  const restartCommand = restartCommandFor(run);
  return {
    ok: true,
    runId,
    action: 'abandon',
    status: 'cancelled',
    workflowName: run.workflow_name,
    owner:
      owner.kind === 'stopped'
        ? { outcome: 'stopped', pid: owner.pid }
        : {
            outcome: 'no_owner_answered',
            thisHost: owner.thisHost,
            recordedHost: owner.recordedOwner?.host ?? null,
            recordedPid: owner.recordedOwner?.pid ?? null,
            recordedUid: owner.recordedOwner?.uid ?? null,
            lastActivityAt: owner.lastActivityAt?.toISOString() ?? null,
          },
    ...(releasedWorktrees ? { releasedWorktrees } : {}),
    ...(cleanupWarnings ? { cleanupWarnings } : {}),
    ...(cascadeFailures > 0 ? { cascadeFailures } : {}),
    ...(blockedParentRunId ? { blockedParentRunId } : {}),
    ...(restartCommand ? { restartCommand } : {}),
  };
}

export function printCleanupWarnings(warnings: readonly string[] = []): void {
  for (const warning of warnings) console.log(`Warning: ${warning}`);
}
