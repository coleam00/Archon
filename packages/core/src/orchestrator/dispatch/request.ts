import type { ResolvedWorkflow } from '@archon/workflows/schemas/workflow';
import { isOperatorPaused } from '@archon/workflows/schemas/pause-cause';
import { runStopRequest } from '@archon/workflows/schemas/run-stop-request';
import {
  isWorkflowWaitContext,
  recordedResumeRefusal,
} from '@archon/workflows/schemas/workflow-run';
import type { WorkflowRun } from '@archon/workflows/schemas/workflow-run';
import * as workflowDb from '../../db/workflows';
import type { WorkflowRequest } from '../../types';
import { getLog } from '../agent-log';
import { buildAmbiguousContinuationPrompt } from './resume-prompt';
import type { DispatchScope } from './scope';

/**
 * The one existing run this dispatch may continue, or `null` for none; `undefined` after several
 * candidates were listed instead. Whether the actor may resume it is `runResume`'s to decide
 * (`continueResume`).
 */
export async function detectContinuation(
  scope: DispatchScope,
  request: WorkflowRequest,
  workflow: ResolvedWorkflow
): Promise<WorkflowRun | null | undefined> {
  const { platform } = scope;
  // A plain `/workflow run <name>` on every platform looks up the conversation's resumable run
  // of that workflow. With two or more candidates the dispatch continues none: it lists them,
  // the operator names one by id, and the dispatch stops. The lookup is a single indexed DB
  // read, so it runs before anything is started.
  const candidates = await findResumableRuns(scope, request, workflow);
  if (candidates.length <= 1) return candidates[0] ?? null;
  getLog().info(
    {
      workflowName: workflow.name,
      candidateRunIds: candidates.map(run => run.id),
      platformType: platform.getPlatformType(),
    },
    'orchestrator.continuation_ambiguous'
  );
  await platform.sendMessage(
    scope.conversationId,
    buildAmbiguousContinuationPrompt(platform, workflow.name, candidates, scope.userMessage)
  );
  return undefined;
}

/**
 * A paused run a new request for its workflow continues without asking. An operator
 * pause ends only on an explicit resume, and continuing a run asked to stop would undo the
 * cancel, so either is offered, not continued.
 */
export function continuesImplicitly(run: WorkflowRun): boolean {
  return run.status === 'paused' && !isOperatorPaused(run) && runStopRequest(run) === undefined;
}

/**
 * The runs this request could continue: the conversation's resumable runs of this workflow,
 * unless the request forces a fresh one. An attention wait is answered rather than
 * continued, and a run whose record refuses a resume (`recordedResumeRefusal`: no checkout,
 * retired files, or a workflow source that could not be used) cannot be, so neither is a
 * candidate.
 */
async function findResumableRuns(
  { conversation, codebase }: Pick<DispatchScope, 'conversation' | 'codebase'>,
  request: WorkflowRequest,
  workflow: ResolvedWorkflow
): Promise<readonly WorkflowRun[]> {
  if (request.force) return [];
  const runs = await workflowDb.listResumableRunsByParentConversation(
    workflow.name,
    conversation.id,
    codebase.id
  );
  return runs.filter(
    run =>
      recordedResumeRefusal(run) === undefined &&
      !(isWorkflowWaitContext(run.metadata.wait) && run.metadata.wait.kind === 'attention')
  );
}
