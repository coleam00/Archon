import type { ResolvedWorkflow } from '@archon/workflows/schemas/workflow';
import type { WorkflowRun } from '@archon/workflows/schemas/workflow-run';
import { messageInput } from '@archon/workflows/workflow-inputs';
import type { RunStartRefusal } from '../../operations/run-start-operation';
import { isNotBegunRefusal } from '../../operations/start-read-back';
import { getLog } from '../agent-log';
import { continuesImplicitly, detectContinuation } from './request';
import { continueResume } from './resume';
import { buildFailedRunResumePrompt } from './resume-prompt';
import { createDispatchScope, type DispatchScope, type DispatchTarget } from './scope';
import { inspectIt, sendRunStartNotices, startInConversation } from './start';

/**
 * Dispatch a typed `/workflow run` once its project is known: continue the conversation's
 * paused run of it through `runResume`, offer the resume or abandon choice for any other prior
 * run, or start a fresh run through `runStart`. Either way it returns once the table admitted,
 * queued or refused it; the run settles on its host, which streams it into the conversation.
 */
export async function dispatchWorkflowRequest(target: DispatchTarget): Promise<void> {
  const scope = createDispatchScope(target);
  const workflow = target.request.definition;
  const resumableRun = await detectContinuation(scope, target.request, workflow);
  if (resumableRun === undefined) return;
  if (resumableRun === null) return startRun(scope, workflow);

  await sendRunStartNotices(scope, { workflow, parseWarnings: scope.parseWarnings });
  if (continuesImplicitly(resumableRun)) await continueResume(scope, workflow, resumableRun);
  else await offerResumeChoice(scope, workflow, resumableRun);
}

/** Start a fresh run of `workflow` in the conversation's project, and send a refusal. */
async function startRun(scope: DispatchScope, workflow: ResolvedWorkflow): Promise<void> {
  const { platform, conversationId, codebase, userMessage, parseWarnings } = scope;
  const outcome = await startInConversation(
    scope,
    { workflow: workflow.name, project: codebase.id, message: userMessage },
    platform.getPlatformType(),
    async () => ({ workflow, parseWarnings })
  );
  // A start that is recorded but did not begin is already posted (`startInConversation`).
  if (outcome.ok || isNotBegunRefusal(outcome.refusal)) return;
  await platform.sendMessage(conversationId, refusalText(workflow, outcome.refusal), {
    segment: 'new',
  });
}

/**
 * The table's refusal in words a chat user can act on. A written start's refusal keeps the
 * table's cause and names its start, which `archon start inspect` shows whole. A refused
 * start is retried by sending the command again, not through `runStart`, and a missing input
 * is supplied through the assistant, as the CLI adds its `--input` flag. The table's text
 * already says how to type a missing message.
 */
function refusalText(workflow: ResolvedWorkflow, refusal: RunStartRefusal): string {
  const workflowName = workflow.name;
  switch (refusal.code) {
    case 'refused':
      return (
        `The start of **${workflowName}** was refused: ${refusal.reason}\n` +
        `Fix the cause, then start it again here. ${inspectIt(refusal)}`
      );
    case 'missing_inputs': {
      const fromMessage = messageInput(workflow.inputs)?.name;
      const names = refusal.inputs.filter(name => name !== fromMessage).map(name => `'${name}'`);
      const ask =
        names.length === 0
          ? ''
          : `Ask the assistant to start **${workflowName}** with a value for ${names.join(', ')}. `;
      return (
        `${refusal.message}\n${ask}` +
        `No worktree was created and no AI cost was incurred. ${inspectIt(refusal)}`
      );
    }
    case 'unknown_workflow':
      return `${refusal.message} ${inspectIt(refusal)}`;
    default:
      return refusal.message;
  }
}

/**
 * A prior run that is not paused is not continued implicitly: show the
 * resume / abandon / force choice instead.
 */
async function offerResumeChoice(
  scope: DispatchScope,
  workflow: ResolvedWorkflow,
  resumableRun: WorkflowRun
): Promise<void> {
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
}
