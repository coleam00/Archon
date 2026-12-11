import type { WorkflowResumeAdmission } from '@archon/workflows/engine-port';
import { InProcessWorkflowEngine } from '@archon/workflows/in-process-engine';
import type { ResolvedWorkflow } from '@archon/workflows/schemas/workflow';
import type { WorkflowRun } from '@archon/workflows/schemas/workflow-run';
import {
  checkedResumeCursor,
  leasedResumeCursor,
  type RunOwnerLease,
} from '@archon/workflows/store';
import { spellWorkflowCommand } from '@archon/workflows/deps';
import { resumeRefusalOf, type ResumeRefusal } from '../../operations/workflow/resume-refusal';
import { recordWorktreeAdoption } from '@archon/isolation';
import * as sqlIsolation from '@archon/core/db/isolation-environments';
import { startRunLiveOwner } from '../../services/run-live-owner';
import { createWorkflowDeps } from '../../workflows/store-adapter';
import { getLog } from '../agent-log';
import { formatResumableRunState } from './resume-prompt';
import { refuseStart } from '../../operations/workflow/launch-outcome';
import { runDetached } from './detached-run';
import type { ProjectSelection } from '../../schemas/conversation';
import type { DispatchScope } from './scope';

export interface ResumeInput {
  workflow: ResolvedWorkflow;
  resumableRun: WorkflowRun;
  resumableWorkingPath: string;
  deferredInputError: Error | undefined;
  /** The thread's project selection the continuation attached, in its request turn. */
  selection: ProjectSelection;
}

/**
 * Continue the detected run under its own id, with the inputs, source and configuration it
 * started with, in the conversation that continues it. A run with no completed node runs
 * again from its first node. Returns once the engine admitted the resume; the run settles
 * detached, so the conversation is free while it works.
 */
export async function continueResume(scope: DispatchScope, input: ResumeInput): Promise<void> {
  const { workflow, resumableRun } = input;
  getLog().info(
    {
      workflowName: workflow.name,
      resumableRunId: resumableRun.id,
      workingPath: resumableRun.working_path,
      platformType: scope.platform.getPlatformType(),
    },
    'orchestrator.resume_detected'
  );
  // The run takes its worktree over again.
  const env = await sqlIsolation.findLatestByCodebaseAndWorkingPath(
    scope.codebase.id,
    input.resumableWorkingPath,
    new Date()
  );
  if (env?.status === 'active')
    await recordWorktreeAdoption(sqlIsolation, env, scope.codebase.default_cwd);
  // A lost claim never falls through to a fresh run on another owner's worktree.
  const engine = new InProcessWorkflowEngine(createWorkflowDeps());
  let resumeOwner: Awaited<ReturnType<typeof startRunLiveOwner>>;
  try {
    resumeOwner = await startRunLiveOwner(resumableRun.id);
  } catch (err) {
    await reportRefusedResume(scope, input, err);
    return;
  }
  let detached = false;
  try {
    const admission = await admitResume(scope, input, engine, resumeOwner.lease);
    if (admission === undefined) return;
    scope.options?.reportLaunch?.({ started: true, runId: resumableRun.id });
    const settled = runDetached({
      platform: scope.platform,
      conversationId: scope.conversationId,
      estate: {
        kind: 'thread',
        conversationId: scope.conversationId,
        conversation: scope.conversation,
        selection: input.selection,
      },
      workflowName: workflow.name,
      runId: resumableRun.id,
      settle: () => admission.settled,
      closeOwner: () => resumeOwner.close(),
    });
    detached = true;
    scope.options?.onRunDetached?.({ kind: 'continued', runId: resumableRun.id, settled });
  } finally {
    if (!detached) await resumeOwner.close();
  }
}

/** The engine's answer to resuming the run; `undefined` after telling the user it did not. */
async function admitResume(
  scope: DispatchScope,
  input: ResumeInput,
  engine: InProcessWorkflowEngine,
  lease: RunOwnerLease
): Promise<WorkflowResumeAdmission | undefined> {
  const { platform, conversationId, conversation, codebase, userId, options } = scope;
  const { workflow, resumableRun } = input;
  try {
    if (options?.runConfig) {
      await refuseStart(
        scope,
        'continuation_refused',
        'This command would resume an existing run, so a new run config cannot be applied. ' +
          'Resume without config, or force a fresh run.'
      );
      return undefined;
    }
    await noticeIgnoredOverrides(scope, workflow, resumableRun);
    return await engine.resume({
      platform,
      conversationId,
      cwd: input.resumableWorkingPath,
      legacyWorkflow: workflow,
      userMessage: scope.userMessage,
      origin: {
        conversationId: conversation.id,
        userId,
        parentConversationId: conversation.id,
      },
      run: resumableRun,
      // A running run got here only through `resumeWorkflow` (`detectContinuation`).
      cursor: leasedResumeCursor(checkedResumeCursor(resumableRun), lease),
      options: {
        codebaseId: codebase.id,
        source: scope.source,
        parseWarnings: scope.parseWarnings,
        baseBranch: scope.codebaseBaseBranch,
        resolveChildIsolation: scope.resolveChildIsolation,
      },
    });
  } catch (err) {
    await reportRefusedResume(scope, input, err);
    return undefined;
  }
}

/**
 * A resume replays the inputs and model bindings stamped on its own row; values
 * supplied on THIS call cannot reach it (the row already exists, so the executor's
 * stamp never fires). Say so rather than accepting them and quietly running
 * something else.
 */
async function noticeIgnoredOverrides(
  { platform, conversationId, options }: DispatchScope,
  workflow: ResolvedWorkflow,
  resumableRun: WorkflowRun
): Promise<void> {
  const resumeStateLabel = formatResumableRunState(resumableRun.status);
  const abandon = spellWorkflowCommand(platform, `abandon ${resumableRun.id}`);
  const suppliedModelBindingNames = [
    ...Object.keys(options?.modelOverrides?.tiers ?? {}),
    ...Object.keys(options?.modelOverrides?.aliases ?? {}),
  ].sort();
  if (options?.inputs && Object.keys(options.inputs).length > 0) {
    const ignored = Object.keys(options.inputs).sort().join(', ');
    getLog().info(
      {
        workflowName: workflow.name,
        resumableRunId: resumableRun.id,
        ignoredKeys: ignored,
      },
      'orchestrator.resume_ignored_supplied_inputs'
    );
    await platform.sendMessage(
      conversationId,
      `▶️ Resuming the ${resumeStateLabel} run of **${workflow.name}** (\`${resumableRun.id}\`), which ` +
        `keeps the inputs it started with — the values you supplied now (${ignored}) were ` +
        'not applied. To run fresh with them instead, abandon that run first ' +
        `(\`${abandon}\`) and re-invoke.`
    );
  }
  if (suppliedModelBindingNames.length > 0) {
    getLog().info(
      {
        workflowName: workflow.name,
        resumableRunId: resumableRun.id,
        ignoredBindings: suppliedModelBindingNames,
      },
      'orchestrator.resume_ignored_model_bindings'
    );
    await platform.sendMessage(
      conversationId,
      `▶️ Resuming the ${resumeStateLabel} run of **${workflow.name}** (\`${resumableRun.id}\`), which ` +
        'keeps the model bindings it started with — the bindings you supplied now ' +
        `(${suppliedModelBindingNames.join(', ')}) were not applied. To run fresh with them ` +
        `instead, abandon that run first (\`${abandon}\`) and re-invoke.`
    );
  }
}

/** Tell the user why the run could not be resumed here, or rethrow what is not a refusal. */
async function reportRefusedResume(
  scope: DispatchScope,
  { workflow, resumableRun, deferredInputError }: ResumeInput,
  err: unknown
): Promise<void> {
  // A refused resume never falls through to a fresh run: the run keeps its state, and
  // another process may own its worktree (#1830 I2).
  const refusal = resumeRefusalOf(err);
  if (refusal === undefined) throw err;
  getLog().info(
    {
      workflowName: workflow.name,
      runId: resumableRun.id,
      refusal: refusal.kind,
      ...(refusal.kind === 'item_held' || refusal.kind === 'checkout_held'
        ? { holderRunId: refusal.holderRunId }
        : {}),
      ...(refusal.kind === 'resource_busy' ? { blocker: refusal.blocker } : {}),
    },
    'orchestrator.resume_refused'
  );
  // The gate deferred a contract violation because this looked like a
  // continuation; when the run does not continue here it is never surfaced
  // anywhere else. Say it rather than let an already-computed, actionable error die.
  const deferredNote =
    deferredInputError && scope.options?.inputs && Object.keys(scope.options.inputs).length > 0
      ? `\n\nAlso note: ${deferredInputError.message}`
      : '';
  await refuseStart(
    scope,
    'continuation_refused',
    chatResumeRefusalText(refusal, workflow.name) + deferredNote
  );
}

/**
 * A resume refusal as chat shows it: an hourglass when the run resumes once other work ends,
 * a warning otherwise.
 */
function chatResumeRefusalText(refusal: ResumeRefusal, workflowName: string): string {
  switch (refusal.kind) {
    case 'resource_busy':
    case 'item_held':
    case 'checkout_held':
    case 'run_limit_full':
    case 'held':
      return `⏳ **${workflowName}** cannot resume yet. ${refusal.message}`;
    case 'not_resumable':
    case 'awaiting_answer':
    case 'live_owner':
    case 'owner_unreachable':
    case 'already_continuing':
    case 'run_files_retired':
    case 'checkout_released':
    case 'checkout_missing':
    case 'outcome_unknown':
      return `⚠️ ${refusal.message}`;
    default: {
      const unhandled: never = refusal;
      throw new Error(`chatResumeRefusalText: unhandled refusal ${JSON.stringify(unhandled)}`);
    }
  }
}
