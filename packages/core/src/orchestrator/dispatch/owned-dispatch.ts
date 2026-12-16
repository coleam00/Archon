import { assertRunCredentials } from '@archon/workflows/run-preflight';
import { assertRunForgeAccess } from '@archon/workflows/run-forge-access';
import type { ResolvedWorkflow } from '@archon/workflows/schemas/workflow';
import { createWorkflowDeps } from '../../workflows/store-adapter';
import { getLog } from '../agent-log';
import { launchRun } from './launch';
import { runSignatureGates, sendRunStartNotices } from './gates';
import { continuesImplicitly, detectContinuation, type Continuation } from './request';
import { continueResume } from './resume';
import { buildFailedRunResumePrompt } from './resume-prompt';
import { createDispatchScope, type DispatchScope, type DispatchTarget } from './scope';
import { prepareExecutableSource, prepareLaunchAiConfiguration } from './source';
import { chatWriters } from '../chat-writers';

/**
 * Dispatch a workflow after the orchestrator resolves a project: gate it, prepare it once,
 * auto-attach the project to the conversation, then continue the detected run or launch a
 * fresh one. Either way it returns once the run is admitted or published; the run settles
 * detached. Every early return after a capture leaves it to the target's owner to reclaim.
 */
export async function dispatchOrchestratorWorkflowOwned(target: DispatchTarget): Promise<void> {
  const scope = createDispatchScope(target);
  const { conversation, codebase } = scope;

  const requested = target.request.definition;
  const continuation = await detectContinuation(scope, target.request, requested);
  if (continuation === undefined) return;
  const { willContinueExistingRun } = continuation;

  const executable = await prepareExecutableSource(scope, requested, continuation);
  if (executable === undefined) return;
  const { workflow } = executable;

  const gates = await runSignatureGates(scope, workflow, willContinueExistingRun);
  if (!gates.ok) return;
  const { resolvedInputs, deferredInputError } = gates;

  await sendRunStartNotices(scope, workflow);
  if (await offerResumeChoice(scope, workflow, continuation)) return;

  // The start selects its project in this turn, under the conversation's lock. A thread that
  // names another project drops that project's checkout; every later checkout binding of the
  // start is guarded by this project (`bindConversationCheckout`).
  const attachProject = (): Promise<void> =>
    chatWriters.selectConversationProject(conversation.id, codebase.id, 'keep-same-project');

  if (executable.kind === 'continue') {
    await attachProject();
    await continueResume(scope, {
      workflow,
      resumableRun: executable.run,
      resumableWorkingPath: executable.workingPath,
      deferredInputError,
    });
    return;
  }

  // A fresh run reads repo config from the project's registered checkout, never from a
  // worktree an earlier run left on this conversation, so uncommitted and gitignored
  // config apply. The run records the result, and every continuation reuses that record.
  const preparedAiConfiguration = await prepareLaunchAiConfiguration(
    scope,
    workflow,
    codebase.default_cwd
  );
  await assertRunCredentials(createWorkflowDeps(), preparedAiConfiguration, {
    cwd: codebase.default_cwd,
  });
  await attachProject();
  // The forge check also returns the inputs naming the repository it judged.
  const inputs = await assertRunForgeAccess(
    createWorkflowDeps(),
    workflow,
    preparedAiConfiguration,
    {
      cwd: codebase.default_cwd,
      settingsCwd: codebase.default_cwd,
      codebaseId: codebase.id,
      supplied: resolvedInputs,
    }
  );

  await launchRun(scope, {
    workflow,
    captured: executable.captured,
    preparedAiConfiguration,
    inputs,
  });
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
  await scope.platform.sendMessage(
    scope.conversationId,
    buildFailedRunResumePrompt(scope.platform, workflow.name, resumableRun, scope.userMessage)
  );
  return true;
}
