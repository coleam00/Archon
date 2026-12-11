import type { JsonValue } from '@archon/workflows/output-ref';
import { resolveRunContinuation } from '../../operations/workflow-continuation';
import { assertRunCredentials } from '@archon/workflows/run-preflight';
import { assertRunForgeAccess } from '@archon/workflows/run-forge-access';
import type { ResolvedWorkflow } from '@archon/workflows/schemas/workflow';
import * as db from '../../db/conversations';
import type { ProjectSelection } from '../../schemas/conversation';
import { withBranchLaunchSource } from '../../workflows/branch-launch-source';
import { createWorkflowDeps } from '../../workflows/store-adapter';
import { getLog } from '../agent-log';
import { launchRun } from './launch';
import { prepareDispatchLanding } from './landing';
import { runSignatureGates, sendRunStartNotices } from './gates';
import { refuseStart } from '../../operations/workflow/launch-outcome';
import {
  continuesImplicitly,
  detectContinuation,
  resolveDispatchAdoption,
  type Continuation,
} from './request';
import { continueResume } from './resume';
import { buildFailedRunResumePrompt } from './resume-prompt';
import {
  createDispatchScope,
  type AdoptionLane,
  type DispatchScope,
  type DispatchTarget,
} from './scope';
import { prepareExecutableSource, prepareLaunchAiConfiguration } from './source';

/**
 * Dispatch a workflow after the orchestrator resolves a project: gate it, prepare it once,
 * auto-attach the project to the conversation, then continue the detected run or launch a
 * fresh one. Either way it returns once the run is admitted or published; the run settles
 * detached. Every early return after a capture leaves it to the target's owner to reclaim.
 */
export async function dispatchOrchestratorWorkflowOwned(target: DispatchTarget): Promise<void> {
  const declaredContinuation = await resolveRunContinuation({
    store: createWorkflowDeps().store,
    ...target.options,
    codebaseId: target.codebase.id,
  });
  const scope = {
    ...createDispatchScope(target),
    declaredContinuation,
  };
  const { conversation, codebase } = scope;

  const requested = target.request.definition;
  // Continuation first: a declared adoption beside the conversation's open runs is refused
  // before the adoption resolver reads the target's worktree or its holder.
  const continuation = await detectContinuation(scope, target.request, requested);
  if (continuation === undefined) return;
  const adoption = await resolveDispatchAdoption(scope, requested);
  const adoptionLane = adoption?.lane;
  const { willContinueExistingRun } = continuation;

  const executable = await prepareExecutableSource(scope, requested, adoption, continuation);
  if (executable === undefined) return;
  const { workflow } = executable;

  const gates = await runSignatureGates(scope, workflow, willContinueExistingRun);
  if (!gates.ok) return;
  const { resolvedInputs, deferredInputError } = gates;

  await sendRunStartNotices(scope, workflow);
  if (await offerResumeChoice(scope, workflow, continuation)) return;

  // The start selects its project in this turn, under the conversation's lock. A thread that
  // names another project drops that project's checkout; the selection is what every later
  // checkout binding of the start is guarded by (`bindConversationCheckout`).
  const attachProject = (): Promise<ProjectSelection> =>
    db.selectConversationProject(conversation.id, codebase.id, 'keep-same-project');

  if (executable.kind === 'continue') {
    const selection = await attachProject();
    await continueResume(scope, {
      workflow,
      resumableRun: executable.run,
      resumableWorkingPath: executable.workingPath,
      deferredInputError,
      selection,
    });
    return;
  }

  // A fresh run reads repo config from the project's registered checkout, never from a
  // worktree an earlier run left on this conversation, so uncommitted and gitignored
  // config apply. An adopted worktree stays the estate. The run records the result, and
  // every continuation reuses that record.
  const launchConfigCwd =
    adoptionLane?.kind === 'reuse-worktree'
      ? adoptionLane.environment.working_path
      : codebase.default_cwd;
  const preparedAiConfiguration =
    executable.branchPrepared ??
    (await prepareLaunchAiConfiguration(scope, adoption, workflow, launchConfigCwd));
  await assertRunCredentials(createWorkflowDeps(), preparedAiConfiguration, {
    cwd: launchConfigCwd,
  });
  const selection = await attachProject();
  const inputs = await checkLaunchForge(scope, workflow, preparedAiConfiguration, {
    adoptionLane,
    launchConfigCwd,
    resolvedInputs,
  });
  // Decided on the definition this dispatch captured and the checkout it runs in, before the
  // run is published, so the run executes what the landing check judged.
  const landing = await prepareDispatchLanding({
    deps: createWorkflowDeps(),
    codebase,
    continuedRun: declaredContinuation?.run,
    workflow,
    inAdoptedWorktree: executable.adoptedEnvironment !== undefined,
    userId: scope.userId,
  });

  await launchRun(scope, {
    workflow,
    captured: executable.captured,
    adoptedEnvironment: executable.adoptedEnvironment,
    adoptionLane,
    preparedAiConfiguration,
    inputs,
    landing,
    selection,
  });
}

/**
 * Check a fresh run's forge needs and return the inputs it starts with: the resolved inputs,
 * plus those naming the repository the check judged. A branch lane's run executes that
 * branch, so its pack settings come from a snapshot of it; remotes come from the project,
 * because that snapshot is an archive with none.
 */
async function checkLaunchForge(
  { codebase }: DispatchScope,
  workflow: ResolvedWorkflow,
  prepared: Parameters<typeof assertRunForgeAccess>[2],
  {
    adoptionLane,
    launchConfigCwd,
    resolvedInputs,
  }: {
    adoptionLane: AdoptionLane | undefined;
    launchConfigCwd: string;
    resolvedInputs: Record<string, JsonValue> | undefined;
  }
): Promise<Record<string, JsonValue> | undefined> {
  const checkForge = (settingsCwd: string) =>
    assertRunForgeAccess(createWorkflowDeps(), workflow, prepared, {
      cwd: codebase.default_cwd,
      settingsCwd,
      codebaseId: codebase.id,
      supplied: resolvedInputs,
    });
  return adoptionLane?.kind === 'checkout-branch'
    ? withBranchLaunchSource(codebase.default_cwd, adoptionLane.taskBranch.branch, checkForge)
    : checkForge(launchConfigCwd);
}

/**
 * A prior run that is not paused is not continued implicitly: show the
 * resume / abandon / force choice instead. True when shown.
 */
async function offerResumeChoice(
  scope: DispatchScope,
  workflow: ResolvedWorkflow,
  { resumableRun }: Continuation
): Promise<boolean> {
  if (!resumableRun?.working_path || continuesImplicitly(resumableRun)) return false;
  getLog().info(
    {
      workflowName: workflow.name,
      resumableRunId: resumableRun.id,
      platformType: scope.platform.getPlatformType(),
    },
    'orchestrator.failed_resume_user_prompted'
  );
  await refuseStart(
    scope,
    'resume_offered',
    buildFailedRunResumePrompt(scope.platform, workflow.name, resumableRun, scope.userMessage)
  );
  return true;
}
