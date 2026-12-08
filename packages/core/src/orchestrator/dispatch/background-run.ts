// The detached half of a background dispatch: submit the run to the engine, then report
// its outcome to the parent conversation. Nothing here throws to the dispatcher.
import { createLogger } from '@archon/paths';
import type { InProcessWorkflowEngine } from '@archon/workflows/in-process-engine';
import { TerminalStatusWriteError } from '@archon/workflows/terminal-status-write';
import { cancelledByNodeLabel } from '@archon/workflows/schemas/run-terminal-reason';
import type { ResolvedWorkflow } from '@archon/workflows/schemas/workflow';
import type { OwnedWorktree } from '@archon/workflows/schemas/workflow-run';
import type { PreparedWorkflowSource } from '@archon/workflows/run-source';
import type { PreparedRunAiConfiguration } from '@archon/workflows/run-preflight';
import { readRunUsageReport } from '@archon/workflows/run-usage-read';
import { formatUsageReport } from '@archon/workflows/run-usage-format';
import type { Conversation } from '../../types';
import { toError } from '../../utils/error';
import type { createWorkflowDeps } from '../../workflows/store-adapter';
import type { createCodebaseChildResolver } from '../../workflows/child-isolation-resolver';
import type { WorkflowRoutingContext } from './background';

/** Lazy-initialized logger (deferred so test mocks can intercept createLogger) */
let cachedLog: ReturnType<typeof createLogger> | undefined;
function getLog(): ReturnType<typeof createLogger> {
  if (!cachedLog) cachedLog = createLogger('orchestrator');
  return cachedLog;
}

type WorkflowDeps = ReturnType<typeof createWorkflowDeps>;
type SubmitResult = Awaited<ReturnType<InProcessWorkflowEngine['submit']>>;

export interface WorkerCheckout {
  cwd: string;
  cutFromCommit?: string;
  resolvedBaseBranch?: string;
  ownedWorktree?: OwnedWorktree;
  /** The registered environment whose worktree is `cwd`; absent when it runs in place. */
  worktreeEnvId?: string;
  baseBranch?: string;
  /** The item's landing branch the run proposes against, over `baseBranch`. */
  baseOverride?: string;
  resolveChildIsolation?: ReturnType<typeof createCodebaseChildResolver>;
}

export interface BackgroundRun {
  ctx: WorkflowRoutingContext;
  workflow: ResolvedWorkflow;
  engine: InProcessWorkflowEngine;
  store: WorkflowDeps['store'];
  workerPlatformId: string;
  workerConv: Conversation;
  preCreatedRun: Awaited<ReturnType<WorkflowDeps['store']['createWorkflowRun']>>;
  preparedSource: PreparedWorkflowSource;
  preparedAiConfiguration: PreparedRunAiConfiguration;
  checkout: WorkerCheckout;
  isolationContext?: {
    branchName?: string;
  };
  closeRunLiveOwner: () => Promise<void>;
}

/** Run the workflow in the worker conversation; resolves once it settles and is reported. */
export async function runInBackground(run: BackgroundRun): Promise<void> {
  const { ctx, workerPlatformId } = run;
  let finalizeConversation: (() => Promise<void>) | undefined;
  try {
    try {
      finalizeConversation = await ctx.platform.prepareBackgroundConversation?.({
        workerConversationId: workerPlatformId,
        parentConversationId: ctx.conversationId,
      });
      const result = await submitRun(run);
      await run.closeRunLiveOwner();
      await surfaceResult(run, result);
    } catch (error) {
      await reportFailure(run, error);
    } finally {
      await finalizeConversation?.();
    }
  } catch (outerError) {
    getLog().error({ err: toError(outerError) }, 'background_workflow_unhandled_error');
  } finally {
    await run.closeRunLiveOwner();
  }
}

function submitRun(run: BackgroundRun): Promise<SubmitResult> {
  const { ctx, workflow, checkout } = run;
  return run.engine.submit({
    platform: ctx.platform,
    conversationId: run.workerPlatformId,
    cwd: checkout.cwd,
    workflow,
    userMessage: ctx.originalMessage,
    origin: {
      conversationId: run.workerConv.id,
      parentConversationId: ctx.conversationDbId,
      userId: ctx.userId,
    },
    options: {
      codebaseId: ctx.codebaseId,
      issueContext: ctx.issueContext,
      isolationContext: run.isolationContext,
      preCreatedRun: run.preCreatedRun,
      source: ctx.source,
      parseWarnings: ctx.parseWarnings,
      baseBranch: checkout.baseBranch,
      resolveChildIsolation: checkout.resolveChildIsolation,
      preparedSource: run.preparedSource,
      preparedAiConfiguration: run.preparedAiConfiguration,
      ...(checkout.cutFromCommit !== undefined ? { cutFromCommit: checkout.cutFromCommit } : {}),
      resolvedBaseBranch: checkout.resolvedBaseBranch,
      ...(checkout.baseOverride ? { baseOverride: checkout.baseOverride } : {}),
      ownedWorktree: checkout.ownedWorktree,
      worktreeEnvId: checkout.worktreeEnvId,
      inputs: ctx.inputs,
      ...(ctx.declaredContinuation
        ? {
            adoptedFromRunId: ctx.declaredContinuation.run.id,
            continuationMode: ctx.declaredContinuation.stamp.mode,
          }
        : {}),
      ...(ctx.modelOverrides
        ? { modelOverrideLayer: { kind: 'raw' as const, overrides: ctx.modelOverrides } }
        : {}),
      ...(ctx.runConfig ? { runConfig: ctx.runConfig } : {}),
    },
  });
}

/** Surface workflow output to parent conversation as a result card */
async function surfaceResult(run: BackgroundRun, result: SubmitResult): Promise<void> {
  const { ctx, workflow } = run;
  let card: { message: string; runId: string };
  if ('summary' in result && result.summary) {
    card = { message: result.summary, runId: result.workflowRunId };
  } else if ('cancelledByNode' in result) {
    card = { message: cancelledByNodeLabel(result.cancelledByNode), runId: result.workflowRunId };
  } else if (!result.success && result.workflowRunId) {
    // Surface failure as a result card so the chat shows status + "View full logs"
    card = {
      message: `Workflow **${workflow.name}** failed: ${result.error}`,
      runId: result.workflowRunId,
    };
  } else {
    return;
  }
  try {
    // Only a settled card reports usage; a handed-off run has nothing to read back yet.
    if (!('handedOff' in result)) {
      const persisted = await run.store.getWorkflowRun(card.runId);
      if (persisted !== null) {
        const usage = await readRunUsageReport(run.store, persisted);
        card.message += `\n\n${formatUsageReport(usage).join('\n')}`;
      } else {
        card.message += '\n\nUsage: unavailable (persisted run unavailable)';
        getLog().warn({ runId: card.runId }, 'workflow_output_usage_unavailable');
      }
    }
  } catch (error) {
    card.message += '\n\nUsage: unavailable (persisted run unavailable)';
    getLog().warn({ err: toError(error), runId: card.runId }, 'workflow_output_usage_unavailable');
  }
  try {
    await ctx.platform.sendMessage(ctx.conversationId, card.message, {
      category: 'workflow_result',
      segment: 'new',
      workflowResult: {
        workflowName: workflow.name,
        runId: card.runId,
      },
    });
  } catch (surfaceError) {
    getLog().warn(
      { err: toError(surfaceError), conversationId: ctx.conversationId },
      'workflow_output_surface_failed'
    );
  }
}

async function reportFailure(run: BackgroundRun, error: unknown): Promise<void> {
  const { ctx, workflow, preCreatedRun } = run;
  const err = toError(error);
  const terminalWriteFailed = error instanceof TerminalStatusWriteError;
  getLog().error(
    {
      err,
      workflowName: workflow.name,
      workerConversationId: run.workerPlatformId,
    },
    terminalWriteFailed ? 'background_workflow_terminal_write_failed' : 'background_workflow_failed'
  );
  await run.closeRunLiveOwner();
  // Surface error to parent conversation — include workflowResult metadata when
  // we have a pre-created run ID so the chat renders a result card with "View full logs"
  const failureRunId = preCreatedRun.id;
  const failureMessage = terminalWriteFailed
    ? `⚠️ Workflow **${workflow.name}** finished, but its final status could not be saved. ` +
      'It may still show as running — check it before starting another.'
    : `Workflow **${workflow.name}** failed: ${err.message}`;
  await ctx.platform
    .sendMessage(
      ctx.conversationId,
      failureMessage,
      failureRunId
        ? {
            category: 'workflow_result',
            segment: 'new',
            workflowResult: { workflowName: workflow.name, runId: failureRunId },
          }
        : undefined
    )
    .catch((sendErr: unknown) => {
      getLog().error({ err: toError(sendErr) }, 'background_workflow_notify_failed');
    });
}
