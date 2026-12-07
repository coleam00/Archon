import { resolve } from 'node:path';
import type { ExecuteWorkflowOptions } from './executor';
import { hydrateResumableRun } from './run-resume';
import { resolveContinuationWorkflow } from './run-source';
import {
  FRESH_RUN_FORBIDDEN_OPTIONS,
  RESUME_FORBIDDEN_OPTIONS,
  type AttentionWatch,
  type AttentionWatchOptions,
  type IWorkflowEngine,
  type WorkflowEngineSubmitInput,
  type WorkflowResumeInput,
  type WorkflowResumeAdmission,
  type WorkflowRunDelivery,
  type WorkflowRunSubscription,
  type WorkflowRunSubscriptionOptions,
} from './engine-port';
import { subscribeToRunTree } from './run-subscription';
import {
  watchAttentionQueue,
  type AttentionStreamLine,
  type AttentionWatchHost,
} from './attention-watch';
import type { WorkflowDeps } from './deps';
import type { WorkflowExecutionResult, WorkflowRun } from './schemas';
import { requireTerminalStatusWrite } from './terminal-status-write';
import { resolveRunExecutionMode } from './container-context';
import { checkoutUse, executionClaim } from './store';

/**
 * A resumed run continues in the checkout it recorded, which is the one the store's resume
 * decides. Anywhere else could be a checkout another run holds.
 */
function assertRecordedCheckout(run: WorkflowRun, cwd: string): void {
  if (run.working_path !== null && resolve(run.working_path) === resolve(cwd)) return;
  throw new Error(
    run.working_path === null
      ? `Run '${run.id}' recorded no checkout, so it cannot resume.`
      : `Run '${run.id}' resumes only in the checkout it recorded, not in another directory.`
  );
}

function rejectOptions(
  options: ExecuteWorkflowOptions | undefined,
  forbidden: readonly (keyof ExecuteWorkflowOptions)[],
  operation: 'submit' | 'resume'
): void {
  for (const field of forbidden) {
    if (options?.[field] !== undefined) {
      throw new Error(`Cannot supply '${field}' to workflow engine ${operation}.`);
    }
  }
}

export class InProcessWorkflowEngine implements IWorkflowEngine {
  /** `attention` is the host's side of `watchAttention`; engines built without it refuse to watch. */
  constructor(
    private readonly deps: WorkflowDeps,
    private readonly attention?: AttentionWatchHost
  ) {}

  async submit(input: WorkflowEngineSubmitInput): Promise<WorkflowExecutionResult> {
    rejectOptions(input.options, FRESH_RUN_FORBIDDEN_OPTIONS, 'submit');
    if (input.options?.preCreatedRun && input.options.preCreatedRun.status !== 'pending') {
      throw new Error('Fresh execution requires a pending pre-created run; use resume instead.');
    }
    const { executeWorkflow } = await import('./executor');
    return executeWorkflow(
      this.deps,
      input.platform,
      input.conversationId,
      input.cwd,
      input.workflow,
      input.userMessage,
      input.origin,
      input.options
    );
  }

  async resume(input: WorkflowResumeInput): Promise<WorkflowResumeAdmission> {
    rejectOptions(input.options, RESUME_FORBIDDEN_OPTIONS, 'resume');
    const continuation = await resolveContinuationWorkflow(this.deps, input.run, input.cwd);
    let workflow = continuation?.workflow;
    if (!workflow) {
      if (!input.legacyWorkflow) {
        throw new Error(
          `Workflow run '${input.run.id}' has no captured source; supply its legacy workflow fallback.`
        );
      }
      if (input.legacyWorkflow.name !== input.run.workflow_name) {
        throw new Error(
          `Legacy workflow fallback '${input.legacyWorkflow.name}' does not match run workflow '${input.run.workflow_name}'.`
        );
      }
      workflow = input.legacyWorkflow;
    }
    assertRecordedCheckout(input.run, input.cwd);
    const hydrated = await hydrateResumableRun(
      this.deps,
      input.run,
      input.cursor,
      checkoutUse(workflow)
    );

    let context: Pick<WorkflowResumeInput, 'cwd' | 'options'> = input;
    if (input.prepareExecution) {
      try {
        context = await input.prepareExecution(structuredClone(hydrated.preCreatedRun));
        rejectOptions(context.options, RESUME_FORBIDDEN_OPTIONS, 'resume');
        assertRecordedCheckout(hydrated.preCreatedRun, context.cwd);
        resolveRunExecutionMode(
          context.options?.execContext,
          context.options?.container,
          hydrated.preCreatedRun.metadata
        );
      } catch (error) {
        await requireTerminalStatusWrite(
          this.deps.store.failWorkflowRun(
            hydrated.preCreatedRun.id,
            error instanceof Error ? error.message : String(error),
            { expectedExecutionClaim: executionClaim(hydrated.preCreatedRun.metadata) }
          ),
          {
            workflowRunId: hydrated.preCreatedRun.id,
            site: 'engine.resume_preparation_failed',
            failure: error,
          }
        );
        throw error;
      }
    }

    const { executeWorkflow } = await import('./executor');
    const settled = executeWorkflow(
      this.deps,
      input.platform,
      input.conversationId,
      context.cwd,
      workflow,
      input.userMessage,
      hydrated.preCreatedRun.origin ?? undefined,
      { ...context.options, ...hydrated }
    );
    return { runId: hydrated.preCreatedRun.id, settled };
  }

  subscribe(
    runId: string,
    listener: (delivery: WorkflowRunDelivery) => void,
    options?: WorkflowRunSubscriptionOptions
  ): Promise<WorkflowRunSubscription> {
    return subscribeToRunTree(this.deps.store, runId, listener, options);
  }

  watchAttention(
    listener: (line: AttentionStreamLine) => void | Promise<void>,
    options: AttentionWatchOptions
  ): Promise<AttentionWatch> {
    if (this.attention === undefined)
      return Promise.reject(new Error('This engine was built without an attention-watch host.'));
    return watchAttentionQueue(this.deps.store, this.attention, listener, options);
  }
}
