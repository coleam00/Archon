import { recordWorktreeAdoption } from '@archon/isolation';
import * as sqlIsolation from '@archon/core/db/isolation-environments';
import { providerRegistry } from '@archon/providers';
import { toRepoPath, toWorktreePath, verifyWorktreeOwnership } from '@archon/git';
import { discoverWorkflowsWithConfig } from '@archon/workflows/workflow-discovery';
import { resolveWorkflowName } from '@archon/workflows/router';
import { prepareRunAiConfiguration } from '@archon/workflows/run-preflight';
import { prepareWorkflowSource, type CapturedSourceOwner } from '@archon/workflows/run-source';
import type { ResolvedWorkflow } from '@archon/workflows/schemas/workflow';
import type { WorkflowRun } from '@archon/workflows/schemas/workflow-run';
import { loadConfig } from '../../config/config-loader';
import {
  assertAdoptionWorktreePolicy,
  resolveRegisteredWorktree,
} from '../../operations/workflow-adoption';
import type { WorkflowRequest } from '../../types';
import { resolveWorkflowSourceRoot } from '../../utils/workflow-source-root';
import { withBranchLaunchSource } from '../../workflows/branch-launch-source';
import { resolveRunWorkflow } from '../../workflows/resolve-run-workflow';
import { createWorkflowDeps } from '../../workflows/store-adapter';
import { getLog } from '../agent-log';
import { refuseStart } from '../../operations/workflow/launch-outcome';
import type { Continuation } from './request';
import type {
  AdoptedEnvironment,
  AdoptionLane,
  CapturedSource,
  DispatchAdoption,
  DispatchScope,
  PreparedAiConfiguration,
} from './scope';

/**
 * The definition a dispatch executes, and the source it executes from: a continuation runs
 * the source its run already froze, a fresh start the source this dispatch captured.
 */
export type ExecutableSource =
  | { kind: 'continue'; workflow: ResolvedWorkflow; run: WorkflowRun; workingPath: string }
  | {
      kind: 'fresh';
      workflow: ResolvedWorkflow;
      captured: CapturedSource;
      /** The adopted run's worktree, for a reuse-worktree lane. */
      adoptedEnvironment: AdoptedEnvironment | undefined;
      /** The AI configuration a checkout-branch lane prepared from its branch snapshot. */
      branchPrepared: PreparedAiConfiguration | undefined;
    };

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
  request: WorkflowRequest,
  requested: ResolvedWorkflow,
  adoption: DispatchAdoption | undefined,
  { resumableRun, willContinueExistingRun }: Continuation
): Promise<ExecutableSource | undefined> {
  const { platform, runCwd } = scope;
  let workflow = requested;
  if (request.kind === 'start' && willContinueExistingRun && resumableRun) {
    const resolved = await resolveRunWorkflow(createWorkflowDeps(), resumableRun, runCwd, platform);
    if (!resolved.ok) {
      await refuseStart(
        scope,
        'continuation_refused',
        `Cannot continue run \`${resumableRun.id}\`: ${resolved.message}` +
          (resolved.resumeHint ? ` ${resolved.resumeHint}` : '')
      );
      return undefined;
    }
    workflow = resolved.workflow;
  }

  // A declared adoption never continues a run (`detectContinuation`), and a continuation
  // always has a working path (`readContinuation`).
  if (willContinueExistingRun && resumableRun?.working_path)
    return {
      kind: 'continue',
      workflow,
      run: resumableRun,
      workingPath: resumableRun.working_path,
    };
  const adoptedEnvironment = await verifyAdoptedWorktree(scope, adoption?.lane);
  return captureFreshRunSource(scope, workflow, adoption, adoptedEnvironment);
}

/** Capture a fresh run's source from where its lane executes. */
async function captureFreshRunSource(
  scope: DispatchScope,
  workflow: ResolvedWorkflow,
  adoption: DispatchAdoption | undefined,
  adoptedEnvironment: AdoptedEnvironment | undefined
): Promise<ExecutableSource | undefined> {
  const { runCwd, owner } = scope;
  const lane = adoption?.lane;
  if (lane?.kind === 'checkout-branch') {
    const branch = await captureFromTaskBranch(scope, lane, workflow, adoption);
    if (branch && adoption) assertAdoptionWorktreePolicy(adoption, branch.workflow);
    return branch && { kind: 'fresh', ...branch, adoptedEnvironment };
  }
  const captureCwd =
    adoptedEnvironment?.working_path ??
    (lane?.kind === 'fresh-worktree' ? scope.codebase.default_cwd : runCwd);
  const captured = await captureFreshSource(
    owner,
    captureCwd,
    workflow,
    scope,
    lane?.kind === 'reuse-worktree' ? captureCwd : undefined
  );
  if (!captured) return undefined; // capture failed, message already sent
  // The definition the run executes is the captured one, which an adopted checkout may hold
  // in a different version than the requested one the dispatch checked.
  if (adoption) assertAdoptionWorktreePolicy(adoption, captured.workflow);
  return {
    kind: 'fresh',
    workflow: captured.workflow,
    captured,
    // The run takes the verified worktree over.
    adoptedEnvironment:
      adoptedEnvironment &&
      (await recordWorktreeAdoption(sqlIsolation, adoptedEnvironment, scope.codebase.default_cwd)),
    branchPrepared: undefined,
  };
}

/**
 * A reuse-worktree lane inherits the adopted run's worktree; its `.archon` belongs to
 * whatever branch that worktree carries, so the frozen source must come from THERE —
 * capturing from the parent checkout would mix vintages exactly as #2660 describes.
 * The registration and ownership are checked before anything is read from it.
 */
async function verifyAdoptedWorktree(
  { codebase }: DispatchScope,
  lane: AdoptionLane | undefined
): Promise<AdoptedEnvironment | undefined> {
  if (lane?.kind !== 'reuse-worktree') return undefined;
  const adoptedEnvironment = await resolveRegisteredWorktree(sqlIsolation, lane);
  await verifyWorktreeOwnership(
    toWorktreePath(adoptedEnvironment.working_path),
    toRepoPath(codebase.default_cwd)
  );
  return adoptedEnvironment;
}

/** A checkout-branch lane captures a read-only snapshot of its branch before isolation exists. */
async function captureFromTaskBranch(
  scope: DispatchScope,
  lane: Extract<AdoptionLane, { kind: 'checkout-branch' }>,
  requested: ResolvedWorkflow,
  adoption: DispatchAdoption | undefined
): Promise<
  | Pick<Extract<ExecutableSource, { kind: 'fresh' }>, 'workflow' | 'captured' | 'branchPrepared'>
  | undefined
> {
  const { owner, codebase } = scope;
  let branch:
    | Pick<Extract<ExecutableSource, { kind: 'fresh' }>, 'workflow' | 'captured' | 'branchPrepared'>
    | undefined;
  await withBranchLaunchSource(codebase.default_cwd, lane.taskBranch.branch, async snapshot => {
    const captured = await captureFreshSource(owner, snapshot, requested, scope, snapshot);
    if (!captured) return;
    branch = {
      workflow: captured.workflow,
      captured,
      branchPrepared: await prepareLaunchAiConfiguration(
        scope,
        adoption,
        captured.workflow,
        snapshot
      ),
    };
  });
  return branch;
}

/** The AI configuration a fresh run launches with, read from `configCwd`. */
export function prepareLaunchAiConfiguration(
  { codebase, userId, options }: DispatchScope,
  adoption: DispatchAdoption | undefined,
  definition: ResolvedWorkflow,
  configCwd: string
): Promise<PreparedAiConfiguration> {
  return prepareRunAiConfiguration(createWorkflowDeps(), definition, configCwd, {
    codebaseId: codebase.id,
    userId,
    aiConfigurationRun: adoption?.adoptedRun,
    runConfig: options?.runConfig,
    ...(options?.modelOverrides
      ? { modelOverrideLayer: { kind: 'raw', overrides: options.modelOverrides } }
      : {}),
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
export async function captureFreshSource(
  owner: CapturedSourceOwner,
  runCwd: string,
  workflow: ResolvedWorkflow,
  scope: Parameters<typeof refuseStart>[0],
  explicitSourceRoot?: string
): Promise<CapturedSource | undefined> {
  try {
    const workflowSourceRoot = explicitSourceRoot ?? (await resolveWorkflowSourceRoot(runCwd));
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
        await refuseStart(
          scope,
          'source_unavailable',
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
    await refuseStart(
      scope,
      'source_unavailable',
      `Could not capture the workflow source for **${workflow.name}**: ${err.message}. ` +
        'Nothing has been started.'
    );
    return undefined;
  }
}
