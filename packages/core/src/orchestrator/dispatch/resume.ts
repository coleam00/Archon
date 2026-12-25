import type { ResolvedWorkflow } from '@archon/workflows/schemas/workflow';
import type { WorkflowRun } from '@archon/workflows/schemas/workflow-run';
import { CLI_WORKFLOW_SURFACE, spellRunCommand } from '@archon/workflows/deps';
import { type RefusalOf, invokeOperation } from '../../operations/operation';
import { operatorOperations } from '../../operations/operator-operations';
import { publicFailureLine, replyText } from '../../utils/public-message';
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
  const deferredNote =
    deferredInputError && options.inputs && Object.keys(options.inputs).length > 0
      ? `\n\nAlso note: ${deferredInputError.message}`
      : '';
  const publicRefusal = formatPublicResumeRefusal(resumableRun, workflow.name, outcome.refusal);
  await platform.sendMessage(
    conversationId,
    replyText(platform, {
      message: outcome.refusal.message + deferredNote,
      publicMessage: publicRefusal + deferredNote,
    })
  );
}

function formatPublicCheckoutRestartAdvice(run: WorkflowRun, restartCommand: string): string {
  if (run.parent_run_id !== null) {
    const abandonParent = spellRunCommand(CLI_WORKFLOW_SURFACE, 'abandon', run.parent_run_id);
    return `It is a workflow: sub-run, and resuming its parent does not continue it. If the checkout is gone, end the parent with \`${abandonParent}\`, then start it again with \`${restartCommand}\` (if the parent is a sub-run too, do this with the top run).`;
  }
  if (run.status === 'failed') {
    return `If the checkout is gone, start the run again with \`${restartCommand}\`.`;
  }
  const abandonRun = spellRunCommand(CLI_WORKFLOW_SURFACE, 'abandon', run.id);
  return `If the checkout is gone, end it with \`${abandonRun}\`, then start it again with \`${restartCommand}\`.`;
}

function formatPublicResumeRefusal(
  run: WorkflowRun,
  workflowName: string,
  refusal: RefusalOf<typeof operatorOperations.runResume>
): string {
  const runId = run.id;
  switch (refusal.code) {
    case 'checkout_released':
      return publicFailureLine(
        (refusal.gone
          ? `Run \`${runId}\` cannot resume: the worktree it runs in was removed.`
          : `Run \`${runId}\` cannot resume: the worktree it runs in is being removed. Resuming again can work if the removal fails and leaves its checkout in place.`) +
          ` ${formatPublicCheckoutRestartAdvice(run, refusal.restartCommand)}`
      );
    case 'checkout_missing':
      return publicFailureLine(
        `Run \`${runId}\` cannot resume: its working path no longer exists. ${formatPublicCheckoutRestartAdvice(run, refusal.restartCommand)}`
      );
    case 'awaiting_answer':
      return `Run \`${runId}\` of **${workflowName}** is paused and waiting for an answer before it can continue.`;
    case 'already_continuing':
      return `Run \`${runId}\` of **${workflowName}** is already being continued by another process.`;
    case 'live_owner':
      return `Run \`${runId}\` of **${workflowName}** is still held by another process. If it stays paused once that process exits, resume it again.`;
    case 'owner_unreachable':
      return `Run \`${runId}\` of **${workflowName}** cannot resume right now: its host could not be reached.`;
    case 'run_limit_full':
      return `Run \`${runId}\` of **${workflowName}** cannot resume right now: the run limit is full.`;
    case 'resource_busy': {
      const holder = refusal.holderRunId
        ? `run \`${refusal.holderRunId}\` currently holds its resource`
        : 'its resource is busy';
      if (refusal.state === 'waiting') {
        return `Run \`${runId}\` of **${workflowName}** is waiting (${holder}) and will continue automatically once capacity frees.`;
      }
      const statusLabel = refusal.state ?? 'stopped';
      return `Run \`${runId}\` of **${workflowName}** stays ${statusLabel} (${holder}); retry the resume once the blocker clears.`;
    }
    case 'item_held':
    case 'checkout_held':
      return refusal.holderRunId
        ? `Run \`${runId}\` of **${workflowName}** cannot resume yet: run \`${refusal.holderRunId}\` holds it.`
        : publicFailureLine(`Run \`${runId}\` of **${workflowName}** cannot resume right now.`);
    case 'outcome_unknown':
      return publicFailureLine(
        `Run \`${runId}\` of **${workflowName}** stopped with an unknown outcome; resume it manually to continue.`
      );
    case 'held':
      return `Run \`${runId}\` of **${workflowName}** is held and stays failed; resume it once no hold keeps it: withdraw the hold (\`holdWithdraw\`) or allow the project (\`holdAllow\`).`;
    case 'not_continuable_here':
      return `Run \`${runId}\` of **${workflowName}** cannot resume from this server. Resume it on the host that runs it (on the CLI: \`${spellRunCommand(CLI_WORKFLOW_SURFACE, 'resume', runId)}\`).`;
    case 'run_files_retired':
      return `Run \`${runId}\` of **${workflowName}** cannot resume: its stored run files were retired.`;
    default:
      return 'restartCommand' in refusal && refusal.restartCommand !== undefined
        ? publicFailureLine(
            `Run \`${runId}\` of **${workflowName}** cannot resume. To start it again, run \`${refusal.restartCommand}\`.`
          )
        : publicFailureLine(`Run \`${runId}\` of **${workflowName}** cannot resume.`);
  }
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
