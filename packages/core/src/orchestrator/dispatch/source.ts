import { providerRegistry } from '@archon/providers';
import { discoverWorkflowsWithConfig } from '@archon/workflows/workflow-discovery';
import { resolveWorkflowName } from '@archon/workflows/router';
import { prepareRunAiConfiguration } from '@archon/workflows/run-preflight';
import { prepareWorkflowSource, type CapturedSourceOwner } from '@archon/workflows/run-source';
import type { ResolvedWorkflow } from '@archon/workflows/schemas/workflow';
import type { WorkflowRun } from '@archon/workflows/schemas/workflow-run';
import { loadConfig } from '../../config/config-loader';
import { resolveWorkflowSourceRoot } from '../../utils/workflow-source-root';
import { resolveRunWorkflow } from '../../workflows/resolve-run-workflow';
import { createWorkflowDeps } from '../../workflows/store-adapter';
import { getLog } from '../agent-log';
import type { Continuation } from './request';
import type { CapturedSource, DispatchScope, PreparedAiConfiguration } from './scope';

/**
 * The definition a dispatch executes, and the source it executes from: a continuation runs
 * the source its run already froze, a fresh start the source this dispatch captured.
 */
export type ExecutableSource =
  | { kind: 'continue'; workflow: ResolvedWorkflow; run: WorkflowRun; workingPath: string }
  | { kind: 'fresh'; workflow: ResolvedWorkflow; captured: CapturedSource };

/**
 * Settle the source a dispatch executes; `undefined` after telling the user it cannot.
 *
 * AFTER resume detection, on purpose. A continuation must execute the source its run
 * already froze; capturing here would freeze current bytes, re-resolve the graph from
 * them, and then hand the executor a run whose recorded capture supplies the commands
 * and scripts — a graph from one moment against resources from another. Capturing a
 * resume also leaves a staging directory nothing adopts.
 *
 * For a fresh run: freeze, then re-resolve the workflow FROM the frozen copy, so the
 * definition executed and the resources beside it are one consistent set of bytes.
 */
export async function prepareExecutableSource(
  scope: DispatchScope,
  requested: ResolvedWorkflow,
  { resumableRun, willContinueExistingRun }: Continuation
): Promise<ExecutableSource | undefined> {
  const { platform, runCwd, owner } = scope;
  let workflow = requested;
  if (willContinueExistingRun && resumableRun) {
    const resolved = await resolveRunWorkflow(createWorkflowDeps(), resumableRun, runCwd, platform);
    if (!resolved.ok) {
      await platform.sendMessage(
        scope.conversationId,
        `Cannot continue run \`${resumableRun.id}\`: ${resolved.message}` +
          (resolved.resumeHint ? ` ${resolved.resumeHint}` : '')
      );
      return undefined;
    }
    workflow = resolved.workflow;
  }

  // A continuation always has a working path (`readContinuation`).
  if (willContinueExistingRun && resumableRun?.working_path)
    return {
      kind: 'continue',
      workflow,
      run: resumableRun,
      workingPath: resumableRun.working_path,
    };
  const captured = await captureFreshSource(owner, runCwd, workflow, scope);
  if (!captured) return undefined; // capture failed, message already sent
  return { kind: 'fresh', workflow: captured.workflow, captured };
}

/** The AI configuration a fresh run launches with, read from `configCwd`. */
export function prepareLaunchAiConfiguration(
  { codebase, userId }: DispatchScope,
  definition: ResolvedWorkflow,
  configCwd: string
): Promise<PreparedAiConfiguration> {
  return prepareRunAiConfiguration(createWorkflowDeps(), definition, configCwd, {
    codebaseId: codebase.id,
    userId,
  });
}

/**
 * Freeze the workflow source and re-resolve the workflow FROM the freeze.
 *
 * A fresh run row is created from the captured bytes — commands and scripts beside
 * the DAG come from the same moment as the DAG itself. Without this, an edited
 * workflow would silently run its new graph against pre-edit command bytes; this is
 * the exact shape #2660 exists to remove, and the exact shape that must be avoided in
 * the fresh-run-in-same-worktree fallback (#2686).
 *
 * On success: hands the staged capture to the owner (`hold`), records the selected
 * workflow name, and returns both the prepared source and the freshly resolved graph.
 * The caller adopts when a run takes over.
 *
 * On failure: sends the user-facing message and returns `undefined`. The caller MUST
 * `return` immediately — the owner reclaims any unadopted capture on the way out, so
 * no manual cleanup is needed.
 */
async function captureFreshSource(
  owner: CapturedSourceOwner,
  runCwd: string,
  workflow: ResolvedWorkflow,
  scope: Pick<DispatchScope, 'platform' | 'conversationId'>
): Promise<CapturedSource | undefined> {
  try {
    const workflowSourceRoot = await resolveWorkflowSourceRoot(runCwd);
    const preparedSource = await prepareWorkflowSource(createWorkflowDeps(), {
      sourceRoot: workflowSourceRoot ?? runCwd,
    });
    // From here the owner reclaims it unless a run adopts it, whichever way we leave.
    owner.hold(preparedSource);
    // Re-resolve only when files were actually frozen. An empty capture means the
    // definition came from the bundled set a binary embeds as constants — immutable for
    // that binary, with nothing on disk to re-read.
    let resolvedWorkflow = workflow;
    if (preparedSource.manifest.scopes.length > 0) {
      const { workflows: capturedWorkflows } = await discoverWorkflowsWithConfig(
        runCwd,
        loadConfig,
        providerRegistry,
        preparedSource.roots
      );
      const reResolved = resolveWorkflowName(
        workflow.name,
        capturedWorkflows.map(w => w.workflow)
      );
      if (!reResolved) {
        // No manual cleanup: the owner reclaims anything unadopted on the way out.
        await scope.platform.sendMessage(
          scope.conversationId,
          `Could not read workflow **${workflow.name}** from this run's captured source. ` +
            'Nothing has been started.'
        );
        return undefined;
      }
      resolvedWorkflow = reResolved;
    }
    return { preparedSource, workflow: resolvedWorkflow };
  } catch (error) {
    const err = error as Error;
    getLog().error({ err, workflowName: workflow.name }, 'workflow.source_capture_failed');
    await scope.platform.sendMessage(
      scope.conversationId,
      `Could not capture the workflow source for **${workflow.name}**: ${err.message}. ` +
        'Nothing has been started.'
    );
    return undefined;
  }
}
