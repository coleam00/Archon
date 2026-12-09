import type { JsonValue } from '@archon/workflows/output-ref';
import { InProcessWorkflowEngine } from '@archon/workflows/in-process-engine';
import type { ResolvedWorkflow } from '@archon/workflows/schemas/workflow';
import type { OwnedWorktree, WorkflowRun } from '@archon/workflows/schemas/workflow-run';
import { startRunLiveOwner, withRunLiveOwner } from '../../services/run-live-owner';
import { createWorkflowDeps } from '../../workflows/store-adapter';
import type { CapturedSource, DispatchScope, PreparedAiConfiguration } from './scope';

export async function submitFreshForeground(
  scope: DispatchScope,
  input: {
    workflow: ResolvedWorkflow;
    freshCaptured: CapturedSource | undefined;
    cwd: string;
    cutFromCommit: string | undefined;
    resolvedBaseBranch?: string;
    ownedWorktree: OwnedWorktree | undefined;
    worktreeEnvId: string | undefined;
    preparedAiConfiguration: PreparedAiConfiguration | undefined;
    setupRun: WorkflowRun | undefined;
    setupOwner: Awaited<ReturnType<typeof startRunLiveOwner>> | undefined;
    resolvedInputs: Record<string, JsonValue> | undefined;
    baseOverride: string | undefined;
    /** Called as the submit starts: from then on the engine owns the run's failure. */
    onSubmitted: () => void;
  }
): Promise<void> {
  const {
    owner,
    platform,
    conversationId,
    conversation,
    codebase,
    userId,
    source,
    options,
    declaredContinuation,
    userMessage,
    parseWarnings,
    codebaseBaseBranch,
    resolveChildIsolation,
  } = scope;
  const {
    workflow,
    freshCaptured,
    cwd,
    cutFromCommit,
    resolvedBaseBranch,
    ownedWorktree,
    worktreeEnvId,
    preparedAiConfiguration,
    setupRun,
    setupOwner,
    resolvedInputs,
    baseOverride,
    onSubmitted,
  } = input;
  // Fresh foreground execution for foreground-default adapters.
  // Reaching this means `resumableRun?.working_path` is falsy, which implies
  // `willContinueExistingRun` was false and the source capture ran. `freshCaptured` is
  // invariantly defined here — the capture-flow helper ran before this.
  if (!freshCaptured) {
    // Should never trigger; the reasoning above is the invariant. If it does, the
    // dispatch would hand a `preparedSource: undefined` to the executor and we are
    // about to fall into the executor's `source_unprepared_live` branch — the
    // mixed-vintage shape #2660 exists to remove — so refuse loudly rather than
    // ship that regression silently.
    throw new Error(
      'orchestrator invariant violated: fresh-foreground dispatch reached without a captured source'
    );
  }
  const freshDeps = createWorkflowDeps();
  const freshEngine = new InProcessWorkflowEngine(freshDeps);
  const captured = freshCaptured;
  const submitFresh = async (): Promise<void> => {
    onSubmitted();
    await freshEngine.submit({
      platform,
      conversationId,
      cwd,
      workflow,
      userMessage,
      origin: {
        conversationId: conversation.id,
        parentConversationId: conversation.id,
        userId,
      },
      options: {
        codebaseId: codebase.id,
        // This start runs inside the conversation's lock, so a typed answer to the run that
        // holds the checkout would queue behind it: refuse instead of waiting. Removed when
        // chat starts leave the lock (#6955). Every other wait of a chat start stays.
        refuseHeldCheckout: true,
        source,
        preparedSource: captured.preparedSource,
        preparedAiConfiguration,
        preCreatedRun: setupRun,
        parseWarnings,
        baseBranch: codebaseBaseBranch,
        resolveChildIsolation,
        capturedSourceOwner: owner,
        inputs: resolvedInputs,
        ...(cutFromCommit !== undefined ? { cutFromCommit } : {}),
        resolvedBaseBranch,
        ...(baseOverride ? { baseOverride } : {}),
        ownedWorktree,
        worktreeEnvId,
        ...(declaredContinuation
          ? {
              adoptedFromRunId: declaredContinuation.run.id,
              continuationMode: declaredContinuation.stamp.mode,
            }
          : {}),
        ...(options?.modelOverrides
          ? {
              modelOverrideLayer: { kind: 'raw' as const, overrides: options.modelOverrides },
            }
          : {}),
        ...(options?.runConfig ? { runConfig: options.runConfig } : {}),
      },
    });
  };
  if (setupOwner) await submitFresh();
  else await withRunLiveOwner(captured.preparedSource.runId, {}, submitFresh);
}
