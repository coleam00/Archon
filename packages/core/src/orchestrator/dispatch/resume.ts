import type { ResolvedWorkflow } from '@archon/workflows/schemas/workflow';
import type { WorkflowRun } from '@archon/workflows/schemas/workflow-run';
import { spellRunCommand } from '@archon/workflows/deps';
import { invokeOperation } from '../../operations/operation';
import { operatorOperations } from '../../operations/operator-operations';
import { formatPublicFailure, replyText } from '../../utils/public-message';
import { getLog } from '../agent-log';
import { formatResumableRunState } from './resume-prompt';
import type { DispatchScope } from './scope';

export interface ResumeInput {
  workflow: ResolvedWorkflow;
  resumableRun: WorkflowRun;
  deferredInputError: Error | undefined;
}

/**
 * Continue the detected run under its own id through the operator table's `runResume`, as
 * this message's actor, over the operator deps the message carries: the table decides
 * whether it may resume, and the host's `continueRun` decides where it executes and streams.
 * Returns once the table admitted or refused the resume. A refusal never falls through to a
 * fresh run: the run keeps its state, and another owner may hold it or its checkout.
 */
export async function continueResume(scope: DispatchScope, input: ResumeInput): Promise<void> {
  const { workflow, resumableRun, deferredInputError } = input;
  const { platform, conversationId, options } = scope;
  getLog().info(
    {
      workflowName: workflow.name,
      resumableRunId: resumableRun.id,
      workingPath: resumableRun.working_path,
      platformType: platform.getPlatformType(),
    },
    'orchestrator.resume_detected'
  );
  await noticeIgnoredInputs(scope, workflow, resumableRun);
  const outcome = await invokeOperation(
    operatorOperations.runResume,
    options.operatorDeps,
    { run: resumableRun.id },
    scope.actor,
    platform.getPlatformType()
  );
  if (outcome.ok) return;
  getLog().info(
    {
      workflowName: workflow.name,
      runId: resumableRun.id,
      refusal: outcome.refusal.code,
      message: outcome.refusal.message,
    },
    'orchestrator.resume_refused'
  );
  // The gate deferred a contract violation because this looked like a continuation; when
  // the run does not continue it is never surfaced anywhere else, so say it here.
  const hasDeferredInputError =
    deferredInputError && options.inputs && Object.keys(options.inputs).length > 0;
  const deferredNote = hasDeferredInputError ? `\n\nAlso note: ${deferredInputError.message}` : '';
  const publicDeferredNote = hasDeferredInputError
    ? `\n\nAlso note: ${formatPublicFailure(deferredInputError, 'The supplied inputs could not be used.')}`
    : '';
  const restartCommand =
    'restartCommand' in outcome.refusal ? outcome.refusal.restartCommand : undefined;
  const publicRefusal =
    outcome.refusal.code === 'checkout_missing'
      ? `Run \`${resumableRun.id}\` cannot resume: its working path no longer exists. To start it again, run \`${outcome.refusal.restartCommand}\`. The server log has the details.`
      : restartCommand !== undefined
        ? `Run \`${resumableRun.id}\` of **${workflow.name}** cannot resume. To start it again, run \`${restartCommand}\`. The server log has the details.`
        : `Run \`${resumableRun.id}\` of **${workflow.name}** cannot resume. The server log has the details.`;
  await platform.sendMessage(
    conversationId,
    replyText(platform, {
      message: outcome.refusal.message + deferredNote,
      publicMessage: publicRefusal + publicDeferredNote,
    })
  );
}

/**
 * A resume replays the inputs stamped on its own row; values supplied on THIS call cannot
 * reach it (the row already exists, so the executor's stamp never fires). Say so rather
 * than accepting them and quietly running something else.
 */
async function noticeIgnoredInputs(
  { platform, conversationId, options }: DispatchScope,
  workflow: ResolvedWorkflow,
  resumableRun: WorkflowRun
): Promise<void> {
  if (!options.inputs || Object.keys(options.inputs).length === 0) return;
  const ignored = Object.keys(options.inputs).sort().join(', ');
  getLog().info(
    { workflowName: workflow.name, resumableRunId: resumableRun.id, ignoredKeys: ignored },
    'orchestrator.resume_ignored_supplied_inputs'
  );
  await platform.sendMessage(
    conversationId,
    `▶️ Resuming the ${formatResumableRunState(resumableRun.status)} run of **${workflow.name}** (\`${resumableRun.id}\`), which ` +
      `keeps the inputs it started with — the values you supplied now (${ignored}) were ` +
      'not applied. To run fresh with them instead, abandon that run first ' +
      `(\`${spellRunCommand(platform, 'abandon', resumableRun.id)}\`) and re-invoke.`
  );
}
