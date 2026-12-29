import type { ResolvedWorkflow } from '@archon/workflows/schemas/workflow';
import { invokeOperation } from '../../operations/operation';
import { operatorOperations } from '../../operations/operator-operations';
import type { RunStartRefusal, RunStarted } from '../../operations/run-start-operation';
import { publicFailureLine, replyText, type ReplyText } from '../../utils/public-message';
import { getLog } from '../agent-log';
import { chatWriters } from '../chat-writers';
import { inputsHeldBackByResume, sendRunStartNotices } from './gates';
import { continuesImplicitly, detectContinuation, type Continuation } from './request';
import { continueResume } from './resume';
import { buildFailedRunResumePrompt } from './resume-prompt';
import { createDispatchScope, type DispatchScope, type DispatchTarget } from './scope';

/**
 * Dispatch a workflow after the orchestrator resolves a project: continue the conversation's
 * paused run of it through `runResume`, offer the resume or abandon choice for any other prior
 * run, or start a fresh run through `runStart`. Either way it returns once the table admitted,
 * queued or refused it; the run settles on its host, which streams it into the conversation.
 */
export async function dispatchWorkflowRequest(target: DispatchTarget): Promise<void> {
  const scope = createDispatchScope(target);
  const { conversation, codebase } = scope;
  const workflow = target.request.definition;
  const continuation = await detectContinuation(scope, target.request, workflow);
  if (continuation === undefined) return;

  await sendRunStartNotices(scope, workflow);
  if (await offerResumeChoice(scope, workflow, continuation)) return;

  // The start selects its project in this turn, under the conversation's lock. A thread that
  // names another project drops that project's checkout; the drain binds the run's checkout
  // only while the conversation is on this project (`bindConversationCheckout`).
  await chatWriters.selectConversationProject(conversation.id, codebase.id, 'keep-same-project');

  const { resumableRun, willContinueExistingRun } = continuation;
  if (willContinueExistingRun && resumableRun) {
    await continueResume(scope, {
      workflow,
      resumableRun,
      deferredInputError: inputsHeldBackByResume(scope, workflow),
    });
    return;
  }
  await startRun(scope, workflow);
}

/**
 * Start a fresh run through the operator table's `runStart`, for this conversation, as this
 * message's actor. The table's drain validates the inputs, checks the forge and credentials,
 * picks the checkout (the conversation's, when it has one) and admits, queues or refuses the
 * start; a refusal is sent via `refusalReply` (with public-safe text on public threads).
 */
async function startRun(scope: DispatchScope, workflow: ResolvedWorkflow): Promise<void> {
  const { platform, conversationId, conversation, codebase, options } = scope;
  const inputs = options.inputs ?? {};
  const outcome = await invokeOperation(
    operatorOperations.runStart,
    options.operatorDeps,
    {
      workflow: workflow.name,
      project: codebase.id,
      message: scope.userMessage,
      ...(Object.keys(inputs).length > 0 ? { inputs: { ...inputs } } : {}),
      conversation: conversation.id,
      ...(options.pullRequest === undefined ? {} : { pullRequest: options.pullRequest }),
    },
    scope.actor,
    platform.getPlatformType()
  );
  if (!outcome.ok) {
    getLog().info(
      {
        workflowName: workflow.name,
        conversationId,
        refusal: outcome.refusal.code,
        message: outcome.refusal.message,
        ...(outcome.refusal.code === 'refused' ? { reason: outcome.refusal.reason } : {}),
      },
      'orchestrator.run_start_refused'
    );
    await platform.sendMessage(
      conversationId,
      replyText(platform, refusalReply(workflow.name, outcome.refusal)),
      {
        segment: 'new',
      }
    );
    return;
  }
  const started = outcome.result;
  const notice = startNotice(workflow.name, started);
  // Its own bubble on the web: it must not read as the end of the run's earlier streamed text,
  // such as the parse warnings `sendRunStartNotices` sent.
  if (notice !== undefined) await platform.sendMessage(conversationId, notice, { segment: 'new' });
  options.onRunStarted?.(started);
}

/**
 * The table's refusal in words a chat user can act on. A written start's refusal keeps the
 * table's cause and names its receipt, which `archon trigger inspect` shows whole. A refused
 * start is retried by sending the command again, not through `runStart`, and a missing input
 * is supplied through the assistant, as the CLI adds its `--input` flag.
 */
function refusalReply(workflowName: string, refusal: RunStartRefusal): ReplyText {
  const inspect = (receiptId: string): string =>
    `Inspect it: \`archon trigger inspect ${receiptId}\``;
  switch (refusal.code) {
    case 'refused': {
      const refusalReason = refusal.refusal?.reason;
      const isPathExists =
        refusalReason === 'launch_preparation_failed' &&
        refusal.refusal?.publicCause === 'path_exists';
      const publicCause =
        refusalReason === 'no_provider_installed'
          ? `The start of **${workflowName}** was refused: no AI provider is installed on the host.`
          : isPathExists
            ? `The start of **${workflowName}** was refused: something already occupies the worktree path (a directory, file, or link) that Archon did not create. Archon leaves it intact; move or remove it, then retry.`
            : publicFailureLine(`The start of **${workflowName}** was refused.`);
      const publicNextStep = isPathExists
        ? inspect(refusal.receiptId)
        : `Fix the cause, then start it again here. ${inspect(refusal.receiptId)}`;
      return {
        message:
          `The start of **${workflowName}** was refused: ${refusal.reason}\n` +
          `Fix the cause, then start it again here. ${inspect(refusal.receiptId)}`,
        publicMessage: `${publicCause}\n${publicNextStep}`,
      };
    }
    case 'missing_inputs': {
      const names = refusal.inputs.map(name => `'${name}'`).join(', ');
      return {
        message:
          `${refusal.message}\n` +
          `Ask the assistant to start **${workflowName}** with a value for ${names}; its ` +
          '`invoke_workflow` tool supplies inputs. No worktree was created and no AI cost was ' +
          `incurred. ${inspect(refusal.receiptId)}`,
      };
    }
    case 'unknown_workflow':
      return {
        message: `${refusal.message} ${inspect(refusal.receiptId)}`,
        publicMessage:
          `${publicFailureLine(`Workflow **${workflowName}** could not be found or loaded.`)} ` +
          "A start reads workflows from the project's base branch as fetched, with the checkout's uncommitted files on top, so a workflow committed only on another branch is not seen: land it on the base branch, or leave it uncommitted while you try it. The project's workflow list (on the CLI: `archon workflow list`) reads the checkout as it is. " +
          inspect(refusal.receiptId),
      };
    case 'start_unreadable':
      return {
        message: refusal.message,
        publicMessage:
          `${publicFailureLine(`The start of **${workflowName}** is recorded as receipt \`${refusal.receiptId}\`, but it could not be read, so nothing runs it. Repair the recorded start rather than starting it again.`)} ` +
          inspect(refusal.receiptId),
      };
    case 'not_permitted':
      return { message: refusal.message };
    case 'continuation_refused':
      return {
        message: refusal.message,
        publicMessage: publicFailureLine(`Cannot continue the prior run of **${workflowName}**.`),
      };
    default:
      return {
        message: refusal.message,
        publicMessage: publicFailureLine(`The start of **${workflowName}** was refused.`),
      };
  }
}

/**
 * What the conversation is told of a start its host did not admit at once: what a queued
 * start waits behind, or that no host has prepared it yet (a hold keeps it, or no host is
 * running), with the command that says which, as `archon workflow run` prints. An admitted
 * run is announced where it streams, by its host.
 */
function startNotice(workflowName: string, started: RunStarted): string | undefined {
  if (started.status === 'pending')
    return (
      `⏳ The start of **${workflowName}** is recorded, but no host has prepared it yet: a hold ` +
      'may keep it, or no host is running. It starts once one prepares it. ' +
      `Inspect it: \`archon trigger inspect ${started.receiptId}\``
    );
  if (started.status !== 'queued') return undefined;
  const disposition = started.start.bindings[0]?.disposition;
  const behind =
    disposition?.status !== 'queued'
      ? 'the runs holding its slot'
      : disposition.blocker.kind === 'run'
        ? `run \`${disposition.blocker.id}\``
        : `queued start \`${disposition.blocker.id}\``;
  return `⏳ **${workflowName}** is queued as run \`${String(started.runId)}\` behind ${behind}; it starts when that ends.`;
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
  if (resumableRun === null || continuesImplicitly(resumableRun)) return false;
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
