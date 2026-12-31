import type { ResolvedWorkflow } from '@archon/workflows/schemas/workflow';
import type { WorkflowRun } from '@archon/workflows/schemas/workflow-run';
import { invokeOperation } from '../../operations/operation';
import { operatorOperations } from '../../operations/operator-operations';
import { getLog } from '../agent-log';
import type { DispatchScope } from './scope';

/**
 * Continue the detected run under its own id through the operator table's `runResume`, as
 * this message's actor, over the operator deps the message carries: the table decides
 * whether it may resume, and the host's `continueRun` decides where it executes and streams.
 * Returns once the table admitted or refused the resume. A refusal never falls through to a
 * fresh run: the run keeps its state, and another owner may hold it or its checkout.
 */
export async function continueResume(
  scope: DispatchScope,
  workflow: ResolvedWorkflow,
  resumableRun: WorkflowRun
): Promise<void> {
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
  const outcome = await invokeOperation(
    operatorOperations.runResume,
    options.operatorDeps,
    { run: resumableRun.id },
    scope.actor,
    platform.getPlatformType()
  );
  if (outcome.ok) return;
  getLog().info(
    { workflowName: workflow.name, runId: resumableRun.id, refusal: outcome.refusal.code },
    'orchestrator.resume_refused'
  );
  await platform.sendMessage(conversationId, outcome.refusal.message);
}
