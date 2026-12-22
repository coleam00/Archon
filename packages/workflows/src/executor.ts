import { runChildWorkflow } from './child-runs';
import { layerRunCredentials } from './run-credential-env';
import { runRepositorySource } from './run-forge-access';
import { observeRunItemMerge } from './item-merge-observe';
import {
  admitWorkflowRun,
  recordRunCheckoutBaseline,
  type HeldClaim,
  type RecordClaim,
} from './run-admission';
import { resolveRunDispatch, type RunDispatch } from './run-dispatch';
import { prepareRunPaths, type PreparedRunPaths } from './run-paths';
import type { PreparedRunAiConfiguration } from './run-preflight';
import {
  establishAdoptedRunSource,
  prepareWorkflowSource,
  type CapturedSourceOwner,
  type PreparedWorkflowSource,
} from './run-source';
import type { OwnedWorktree, WorkflowRunOrigin } from './schemas/workflow-run';
export type {
  ChildIsolationRequest,
  ChildIsolationResolver,
  ChildIsolationResult,
} from './child-isolation';
export type { ContainerRunContext, ContainerWriteBackBackend } from './container-context';
/**
 * Workflow Executor - runs DAG-based workflows
 */
import { createLogger } from '@archon/paths';
import type { ExecutionContext } from '@archon/provider-contract';
import type { ChildIsolationResolver } from './child-isolation';
import type { ContainerRunContext } from './container-context';
import {
  executeDagWorkflow,
  type ExecuteDagWorkflowOptions,
  type PriorRunUsage,
} from './dag-executor';
import type { ChildWorkflowOutcome, RunChildWorkflowArgs } from './dag/child-run';
import type { IWorkflowPlatform, ReleaseVerificationImages, WorkflowDeps } from './deps';
import type { RunPhase } from './executor-shared';
import { runWithAdoptedRunDir, runWithRunRepository } from './workflow-variables';
import { withContainerArtifactsRoot } from './artifact-writes';
import { withContainerRelease } from './dag/container-gate';
import { withOwnRun, type OwnRun } from './own-run';
import { announceRunStart } from './run-start';
import { WorkflowExecutionHandoffError } from './engine-port';
import {
  recordStartFailure,
  recordUnhandledRunFailure,
  settleRunOutcome,
  type RunExitState,
} from './run-outcome';
import type {
  ResolvedWorkflow,
  WorkflowExecutionResult,
  WorkflowRun,
  WorkflowRunNodeSession,
  WorkflowSource,
} from './schemas';
import {
  SUBRUN_METADATA_KEYS,
  isTerminalRunStatus,
  readRunDispatchMetadata,
  readSubrunMetadata,
  type ContinuationMode,
} from './schemas';
import type { JsonValue } from './output-ref';
import type { WorkflowRunConfigInput } from './schemas/run-config';
import { RUN_GRAPH_METADATA_KEY, runGraphSchema } from './schemas/terminal-record';
import {
  executionClaim,
  type CheckoutClaimedRun,
  type PersistedNodeOutput,
  type PriorFailedNode,
} from './store';
import type { ResumeCause } from './run-resume';
import { requireTerminalStatusWrite } from './terminal-status-write';
import { enterRunExecution, releaseRunScratch } from './run-scratch';
import { keepAwake } from './utils/keep-awake';
import { defaultRunInputs } from './workflow-inputs';

/** Lazy-initialized logger (deferred so test mocks can intercept createLogger) */
let cachedLog: ReturnType<typeof createLogger> | undefined;
function getLog(): ReturnType<typeof createLogger> {
  if (!cachedLog) cachedLog = createLogger('workflow.executor');
  return cachedLog;
}

/**
 * Resume state may only appear together with `preCreatedRun` — passing prior
 * outputs or usage without the resumed row would silently inject state into a
 * freshly-created run. A fresh run a host pre-created (an admitted start, in core's
 * `resource-start-host.ts`) supplies `preCreatedRun` alone.
 */
type ResumePayload =
  | {
      preCreatedRun: CheckoutClaimedRun;
      priorCompletedNodes?: Map<string, PersistedNodeOutput>;
      /** The prior pass's failures; replayed only when `resumeCause` is `continue_after_wait`. */
      priorFailedNodes?: Map<string, PriorFailedNode>;
      resumeCause?: ResumeCause;
      /**
       * The pass was claimed by an operator's resume by hand. Only such a pass re-drives a
       * child that holds an unknown outcome; absent, it does not.
       */
      claimedByHand?: boolean;
      priorUsage?: PriorRunUsage;
      priorNodeSessions?: readonly WorkflowRunNodeSession[];
    }
  | {
      preCreatedRun?: undefined;
      priorCompletedNodes?: undefined;
      priorFailedNodes?: undefined;
      resumeCause?: undefined;
      claimedByHand?: undefined;
      priorUsage?: undefined;
      priorNodeSessions?: undefined;
    };

/**
 * Optional parameters for {@link executeWorkflow}. All trailing args live here
 * so call sites stay readable as new options accrue.
 *
 * To resume a prior run, obtain the run, prior outputs, and prior usage from
 * `hydrateResumableRun` from `./run-resume`
 * and spread them in. The executor never queries the store for a prior run on
 * its own; that decision belongs at the call site.
 */
export type ExecuteWorkflowOptions = ResumePayload & {
  /** Refuse a fresh run instead of waiting for its resource, item, checkout, hold or limit. */
  noWait?: boolean;
  /** The run whose node started this one in the foreground (`CheckoutUse.callerRunId`). */
  callerRunId?: string;
  /** Binds host termination handling to the admitted execution, before any node can publish a pause. */
  onExecutionClaimed?: (claim: string | null) => void;
  /** Transfers scratch cleanup to a host that must drain it after reporting the outcome. */
  deferScratchCleanup?: (cleanup: () => Promise<void>) => void;
  ownedWorktree?: OwnedWorktree;
  /**
   * The registered isolation environment whose worktree is `cwd`, created for this run
   * or handed on to it. Absent for an in-place or container run, and for a resume whose
   * host does not know it: such a run never moves a guarded node's scratch (#6750).
   */
  worktreeEnvId?: string;
  preparedAiConfiguration?: PreparedRunAiConfiguration;
  /** Codebase ID for env vars + isolation context. */
  codebaseId?: string;
  /**
   * Caller-provided base branch fallback for `$BASE_BRANCH`, normally the
   * codebase's stored `default_branch`. Repo config still wins when
   * `worktree.baseBranch` is set, and `baseOverride` wins over both; git
   * auto-detection remains the last resort.
   */
  baseBranch?: string;
  /** Already resolved checkout base, including unresolved empty; recorded resumes take priority. */
  resolvedBaseBranch?: string;
  /**
   * Per-dispatch base-branch override (CLI `--base <branch>`, else the landing branch of
   * the item the fresh run is on), the top precedence level for `$BASE_BRANCH` — above
   * repo config and the codebase default. Mirrors `IsolationRequest.baseOverride`, which does the same for
   * the worktree cut-from, so one flag drives both halves of "base". Passing
   * the override through `baseBranch` instead would rank it BELOW
   * `worktree.baseBranch`, so a repo with that config set would cut its
   * worktree from the override while reporting the configured branch here.
   */
  baseOverride?: string;
  /**
   * GitHub issue/PR context. When provided:
   * - Stored in `WorkflowRun.metadata` as `{ github_context }`
   * - Substituted into `$CONTEXT` / `$EXTERNAL_CONTEXT` / `$ISSUE_CONTEXT` variables
   * - Appended to prompts that reference none of those variables
   * Expected format: Markdown with title, author, labels, and body.
   */
  issueContext?: string;
  /** Worktree / branch metadata for isolation-aware nodes. */
  isolationContext?: {
    branchName?: string;
  };
  /**
   * Discovery source of the workflow (bundled / global / project). Used only
   * for anonymous telemetry — bundled workflows report their real name, custom
   * ones report `"custom"`. Optional: defaults to the `"custom"`/project
   * treatment when a caller doesn't thread it through.
   */
  source?: WorkflowSource;
  /**
   * Keys the engine dropped from this workflow's YAML (#2213), as produced by
   * discovery. Recorded on the run as a `workflow_parse_warnings` event at
   * start, so the finding survives independently of whether the chat/console
   * notification could be delivered — and so it exists for CLI- and REST-started
   * runs, which have no conversation to post into. Optional: a caller that
   * doesn't thread it through simply records nothing.
   */
  parseWarnings?: readonly string[];
  /**
   * Execution context resolved by the isolation seam: `{ kind: 'host' }` (default)
   * runs on the Archon host; `{ kind: 'container', … }` (folder-project container
   * backend, Phase B) runs provider turns and subprocesses inside the prepared
   * container. Threaded verbatim into `executeDagWorkflow`. Defaults to host when
   * absent, so every existing caller is unchanged.
   */
  execContext?: ExecutionContext;
  /**
   * Container run context (folder-project container backend, Phase C). Present
   * only when `execContext.kind === 'container'`; carries the prepared env id, the
   * write-back policy, and the backend port the engine drives for suspend,
   * write-back and teardown. Absent for host runs. A container run executes a
   * `preCreatedRun`: the engine releases its container before the run's terminal write.
   */
  container?: ContainerRunContext;
  /**
   * Per-child isolation resolver (#2121 slice 2, PR-A). A structural port the
   * engine calls once per `workflow:` child whose node declares
   * `isolation: 'worktree'`, to obtain a per-child worktree cwd + branch. Built by
   * the caller (CLI/orchestrator via `@archon/core`) over `WorktreeProvider` so
   * `@archon/workflows` never imports `@archon/isolation`. Absent → a
   * `isolation: 'worktree'` node fails fast (never a silent shared-checkout
   * fallback). Threaded into the child-spawn closure.
   */
  resolveChildIsolation?: ChildIsolationResolver;
  /**
   * Declared inputs supplied by a DIRECT top-level invocation (#2554) — the CLI's
   * `--input name=value`, `runStart`'s `inputs` map, or the console's run form —
   * which may also set one of the workflow's pack settings for this run.
   * The top layer of the run's `$INPUTS`: the fresh run layers them over its pack's
   * settings and its declared defaults and stamps the result onto the row's
   * `metadata.inputs`, the same key a `workflow:` parent writes for its child, so every
   * delivery path (`$INPUTS.<name>` on AI/prompt surfaces, `INPUTS_<UPPER_SNAKE>` for
   * bash/script) reads it and the values survive a cold resume.
   *
   * Logical values: a restart or detached child passes the map its row recorded
   * (`readSubrunMetadata`), so a binding's number or boolean stays one. Text from
   * `--input` or chat arrives as strings.
   *
   * ALREADY RESOLVED by the invocation gate (`resolveTopLevelInputs`), which validates
   * against the workflow's declared `inputs:` and its pack's settings before any
   * worktree, clone, or AI cost — like `baseOverride` and `parseWarnings`, this is a
   * caller-resolved value. The executor does not re-validate: it would run after the
   * cost the gate exists to prevent, and its message would be shaped for the wrong surface.
   *
   * Ignored on a resume: the row already carries the inputs fixed at its start.
   */
  inputs?: Readonly<Record<string, JsonValue>>;
  /**
   * Between-run continuation (#2747): the terminal run whose estate this run
   * adopted (`--adopt`) or superseded (`--supersedes`). Written once onto the
   * fresh run row's `adopted_from_run_id` — never on resume — and announced on
   * THIS run's event log as `workflow.run_adopted` so the chain renders without
   * joining on the column. The lane itself is resolved by the caller before
   * dispatch; the executor only records provenance.
   */
  adoptedFromRunId?: string;
  /** The item a fresh run belongs to, written once on the row this call creates. */
  item?: string;
  /** How `adoptedFromRunId` continues: estate adoption or fresh-lane supersession. */
  continuationMode?: ContinuationMode;
  /** One model-binding phase: raw at invocation boundaries, resolved for child runs. */
  modelOverrideLayer?: import('./run-preflight').RunAiConfigurationOptions['modelOverrideLayer'];
  /** Validated sparse config supplied by a fresh CLI/HTTP workflow invocation. */
  runConfig?: WorkflowRunConfigInput;
  /**
   * The frozen source this run executes, from {@link prepareWorkflowSource}.
   *
   * Callers that run a workflow read off disk MUST prepare one and discover the workflow
   * from it, so the YAML being executed and the commands and scripts beside it are one
   * consistent set of bytes. Omitting it is for in-process callers that build a
   * definition themselves and have no on-disk source to freeze.
   *
   * Ignored on a resume: the run resolves the source it recorded at start.
   */
  preparedSource?: PreparedWorkflowSource;
  /**
   * The commit the run's worktree branch was cut from, supplied only by a caller whose
   * isolation step created that branch for this run (#3305). Recorded on the run's
   * checkout baseline; never inferred when absent. Ignored on a resume.
   */
  cutFromCommit?: string;
  /**
   * The owner's adopt/hold handle from the surrounding `withCapturedSource`. When set,
   * `executeWorkflow` calls `adopt()` itself — at the rename success site — so a rename
   * failure leaves the staged directory un-adopted and the wrap's `finally` reclaims
   * it. When omitted, the caller owns adoption, as one that moves the staged capture
   * itself does. Never set by a caller that did not wrap itself in `withCapturedSource`.
   */
  capturedSourceOwner?: CapturedSourceOwner;
};

/**
 * Execute a complete DAG-based workflow.
 *
 * Required positional args carry identity and dependencies. Everything else
 * lives in `opts` ({@link ExecuteWorkflowOptions}). To resume a prior run,
 * call `hydrateResumableRun` (`./run-resume`) first and spread its result into `opts` —
 * the executor does not perform resume detection on its own.
 */
export async function executeWorkflow(
  callerDeps: WorkflowDeps,
  platform: IWorkflowPlatform,
  conversationId: string,
  cwd: string,
  workflow: ResolvedWorkflow,
  userMessage: string,
  origin?: WorkflowRunOrigin,
  opts: ExecuteWorkflowOptions = {}
): Promise<WorkflowExecutionResult> {
  const container = withContainerRelease(callerDeps, opts.container, opts.preCreatedRun?.id);
  const { releaseContainerIfEnded } = container;
  // Outermost, so its writes reach the container release through the store it delegates to.
  const ownRun = withOwnRun(container.deps);
  const { deps } = ownRun;
  // The claim this process holds: handed over `running` by a resume, or won at admission.
  let held: HeldClaim | undefined;
  const recordClaim: RecordClaim = claim => {
    held = claim;
    ownRun.own(claim.runId);
    opts.onExecutionClaimed?.(claim.claim);
  };
  const handedOver = opts.preCreatedRun;
  if (handedOver?.status === 'running')
    recordClaim({ runId: handedOver.id, claim: executionClaim(handedOver.metadata) });

  const started = await startRun(
    deps,
    platform,
    conversationId,
    cwd,
    workflow,
    userMessage,
    origin,
    opts,
    recordClaim
  ).catch(async (error: unknown) => {
    await recordStartFailure(deps, error, held, handedOver);
    throw error;
  });
  if (started.stopped) return started.result;
  const { dispatch, workflowRun, paths, withArtifactWrites, guardedScratchCleanup } = started.value;

  // Wrap execution in try-catch to ensure workflow is marked as failed on any error.
  //
  // Hold a Windows keep-awake request for the executing window (see
  // utils/keep-awake.ts for the Modern Standby / mid-run-death rationale and
  // best-effort semantics). Source establishment is inside the paired window;
  // its stopped results also release through this try's finally.
  keepAwake.acquire();
  const leaveRunExecution = enterRunExecution(workflowRun.id);
  const exit: RunExitState = { executionStopped: false, terminalStatusWriteFailed: false };
  // Built once the run's GitHub credential is layered: an end before then reads nothing,
  // rather than reading the forge as whoever the host's ambient credential names.
  let observeMerge: (() => Promise<void>) | undefined;
  try {
    const sourced = await establishAdoptedRunSource(
      deps,
      platform,
      conversationId,
      workflowRun,
      paths.workflowSourceDir,
      opts,
      dispatch.isContinuation,
      dispatch.execution
    );
    if (sourced.stopped) {
      exit.executionStopped = true;
      return sourced.result;
    }
    const { workflowSourceRoots } = sourced.value;
    const adoptedRunDir = sourced.value.adoptedRunDir();

    await layerRunCredentials(
      deps,
      dispatch,
      { runId: workflowRun.id, cwd, codebaseId: opts.codebaseId, artifactsDir: paths.artifactsDir },
      withArtifactWrites
    );
    if (workflowRun.item_id !== null)
      observeMerge = onceObservedMerge(deps, workflowRun, dispatch.prepared.config);
    await recordRunGraph(deps, workflow, workflowRun);
    const runRepository = await runRepositoryValue(
      deps,
      workflow,
      workflowRun,
      dispatch.execution.execContext
    );
    await announceRunStart(
      deps,
      platform,
      conversationId,
      cwd,
      workflow,
      workflowRun,
      userMessage,
      opts,
      dispatch,
      paths
    );

    // The adopted-dir scope (#2747) encloses only the DAG: a child sub-run spawned
    // from a node re-enters
    // `executeWorkflow` and scopes its own (absent) adoption.
    const dagResult = await runWithAdoptedRunDir(adoptedRunDir, () =>
      runWithRunRepository(runRepository, () =>
        withArtifactWrites(() =>
          executeDagWorkflow(
            dagArgs(deps, platform, conversationId, cwd, workflow, workflowRun, opts, {
              dispatch,
              paths,
              workflowSourceRoots,
              observeItemMerge: observeMerge,
              guardedScratchCleanup,
            })
          )
        )
      )
    );
    // Before the outcome is read, so a stopped sub-run's parent sees it ended. A DAG that
    // handed the run to a successor (an object result) leaves the stop to that successor.
    if (typeof dagResult !== 'object') await ownRun.recordRequestedStop();
    return await settleRunOutcome(
      deps,
      platform,
      conversationId,
      workflowRun,
      dagResult,
      opts,
      exit
    );
  } catch (error) {
    exit.executionStopped ||= error instanceof WorkflowExecutionHandoffError;
    if (exit.executionStopped) throw error;
    // A run an operator stopped ends cancelled, whatever its unwinding threw.
    await ownRun.recordRequestedStop();
    return await recordUnhandledRunFailure(
      deps,
      platform,
      conversationId,
      workflow,
      workflowRun,
      paths.logDir,
      error,
      exit
    );
  } finally {
    // Release the keep-awake request FIRST — before the backstop DB calls that
    // may throw — so it always pairs with the acquire above this try, on every
    // exit path (success, thrown error, or backstop failure).
    keepAwake.release();
    leaveRunExecution();
    // Before the backstop: a run left running is held before it is failed, and a stop an
    // operator requested ends it cancelled, not failed.
    await endOwnRunAtExit(ownRun, workflowRun.id, exit.executionStopped);
    if (!exit.terminalStatusWriteFailed) {
      if (!exit.executionStopped) await failRunLeftRunning(deps, workflowRun.id);
      await releaseContainerIfEnded?.();
      if (!exit.executionStopped && observeMerge)
        await observeMergeAfterEnd(deps, workflowRun.id, observeMerge);
      await releaseScratchOnExit(deps, workflowRun, opts.deferScratchCleanup);
      await releaseResourcesOnExit(
        deps,
        workflowRun.id,
        opts.container?.backend.releaseVerificationImages?.bind(opts.container.backend)
      );
    }
  }
}

interface StartedRun {
  dispatch: RunDispatch;
  workflowRun: WorkflowRun;
  paths: PreparedRunPaths;
  /**
   * A container mounts this run's artifacts directory read-write, so engine writes into
   * it are checked against links the container planted. Entered on every run so a
   * child run never inherits its parent's root.
   */
  withArtifactWrites: <T>(operation: () => T) => T;
  /** See `RunInputs.guardedScratchCleanup`: admission's exclusivity on a host worktree. */
  guardedScratchCleanup: boolean;
}

/**
 * Resolve the dispatch, admit the run, prepare its directories and record its checkout
 * baseline. Each phase either hands its value on or ends the execution with a result.
 */
async function startRun(
  deps: WorkflowDeps,
  platform: IWorkflowPlatform,
  conversationId: string,
  cwd: string,
  workflow: ResolvedWorkflow,
  userMessage: string,
  origin: WorkflowRunOrigin | undefined,
  opts: ExecuteWorkflowOptions,
  recordClaim: RecordClaim
): Promise<RunPhase<StartedRun>> {
  const dispatched = await resolveRunDispatch(
    deps,
    platform,
    conversationId,
    cwd,
    workflow,
    origin,
    opts
  );
  if (dispatched.stopped) return dispatched;
  const dispatch = dispatched.value;

  const admitted = await admitWorkflowRun(
    deps,
    platform,
    conversationId,
    cwd,
    workflow,
    userMessage,
    origin,
    opts,
    dispatch,
    recordClaim
  );
  if (admitted.stopped) return admitted;
  const { workflowRun, checkoutBaselineSample, checkoutExclusive } = admitted.value;

  const paths = await prepareRunPaths(
    deps,
    platform,
    conversationId,
    cwd,
    workflow,
    workflowRun,
    opts.codebaseId
  );
  if (paths.stopped) return paths;
  const artifactsRoot =
    dispatch.execution.execContext.kind === 'container' ? paths.value.artifactsDir : undefined;
  const withArtifactWrites = <T>(operation: () => T): T =>
    withContainerArtifactsRoot(artifactsRoot, operation);

  if (checkoutBaselineSample !== undefined) {
    const baselineFailure = await withArtifactWrites(() =>
      recordRunCheckoutBaseline(
        deps,
        platform,
        conversationId,
        workflowRun,
        checkoutBaselineSample,
        paths.value.artifactsDir,
        opts.cutFromCommit
      )
    );
    if (baselineFailure) return { stopped: true, result: baselineFailure };
  }
  return {
    stopped: false,
    value: {
      dispatch,
      workflowRun,
      paths: paths.value,
      withArtifactWrites,
      guardedScratchCleanup:
        checkoutExclusive &&
        opts.worktreeEnvId !== undefined &&
        dispatch.execution.execContext.kind === 'host',
    },
  };
}

/** Capture the loaded graph on both fresh execution and resume before any node runs. */
async function recordRunGraph(
  deps: WorkflowDeps,
  workflow: ResolvedWorkflow,
  workflowRun: WorkflowRun
): Promise<void> {
  const graph = runGraphSchema.parse({
    node_ids: workflow.nodes.map(node => node.id),
    ...(workflow.returns !== undefined ? { returns: workflow.returns } : {}),
  });
  await deps.store.updateWorkflowRun(workflowRun.id, {
    metadata: { [RUN_GRAPH_METADATA_KEY]: graph },
  });
  workflowRun.metadata = { ...workflowRun.metadata, [RUN_GRAPH_METADATA_KEY]: graph };
}

/**
 * Declared-input defaults for a run started before runs fixed their inputs at start.
 *
 * A fresh run resolves its complete `$INPUTS` when it starts (pack settings, declared
 * defaults, supplied values) and marks its row `dispatch.inputs_resolved`, so the row is
 * the whole answer and a resume keeps it. A row without that mark holds only what its
 * caller supplied; for it the defaults are still layered under the row here, from the
 * definition, as such runs always had them. The overlay rides the LOGICAL sibling key
 * (#2637) and is never persisted.
 */
function withDeclaredInputDefaults(
  workflow: ResolvedWorkflow,
  workflowRun: WorkflowRun
): WorkflowRun {
  const metadata = workflowRun.metadata as Record<string, unknown> | undefined;
  if (readRunDispatchMetadata(metadata)?.inputs_resolved === true) return workflowRun;
  const declaredDefaults = defaultRunInputs(workflow.inputs);
  if (!declaredDefaults) return workflowRun;
  return {
    ...workflowRun,
    metadata: {
      ...metadata,
      [SUBRUN_METADATA_KEYS.inputsValues]: {
        ...declaredDefaults,
        ...(readSubrunMetadata(metadata).inputs ?? {}),
      },
    },
  };
}

/**
 * The run's `ARCHON_RUN_REPOSITORY`, read once from the inputs the run executes with and
 * the project's registered repository URL; `''` for a container run, which cannot reach
 * the host's forge. Fresh runs, continuations and `workflow:` children all pass here.
 */
async function runRepositoryValue(
  deps: WorkflowDeps,
  workflow: ResolvedWorkflow,
  workflowRun: WorkflowRun,
  execContext: ExecutionContext
): Promise<string> {
  if (execContext.kind !== 'host') return '';
  const executingRun = withDeclaredInputDefaults(workflow, workflowRun);
  const codebase =
    executingRun.codebase_id === null
      ? null
      : await deps.store.getCodebase(executingRun.codebase_id);
  const inputs = readSubrunMetadata(
    executingRun.metadata as Record<string, unknown> | undefined
  ).inputs;
  return JSON.stringify(runRepositorySource(workflow, inputs, codebase?.repository_url ?? null));
}

function dagArgs(
  deps: WorkflowDeps,
  platform: IWorkflowPlatform,
  conversationId: string,
  cwd: string,
  workflow: ResolvedWorkflow,
  workflowRun: WorkflowRun,
  opts: ExecuteWorkflowOptions,
  run: {
    dispatch: RunDispatch;
    paths: PreparedRunPaths;
    workflowSourceRoots: ExecuteDagWorkflowOptions['workflowSourceRoots'];
    observeItemMerge: ExecuteDagWorkflowOptions['observeItemMerge'];
    guardedScratchCleanup: boolean;
  }
): ExecuteDagWorkflowOptions {
  const { dispatch, paths } = run;
  const { baseBranch, prepared } = dispatch;
  const { config, aiProfile, resolvedModelOverrides, scope, effectiveRunConfig } = prepared;
  return {
    deps,
    platform,
    conversationId,
    cwd,
    workflow,
    workflowRun: withDeclaredInputDefaults(workflow, workflowRun),
    workflowProvider: scope.provider,
    workflowModel: scope.model,
    artifactsDir: paths.artifactsDir,
    guardedScratchCleanup: run.guardedScratchCleanup,
    stateDir: paths.stateDir,
    logDir: paths.logDir,
    baseBranch,
    docsDir: dispatch.docsDir,
    config,
    configuredCommandFolder: config.commands.folder,
    issueContext: opts.issueContext,
    priorCompletedNodes: opts.priorCompletedNodes,
    // Only a run continued after a pause has moved past its earlier failures.
    replayedFailures:
      opts.resumeCause === 'continue_after_wait' ? opts.priorFailedNodes : undefined,
    aiProfile,
    workflowPreset: scope.preset,
    scopeArtifactsDir: paths.scopeArtifactsDir,
    execContext: dispatch.execution.execContext,
    containerCtx: dispatch.execution.container,
    // Sub-run closure (#2121 Phase 2): captures executeWorkflow (this module — no
    // import cycle) so a `workflow:` node can spawn a governed child run in-process.
    // Also captures the per-child isolation resolver (slice 2, PR-A) so an
    // `isolation: 'worktree'` child gets its own worktree cwd.
    runChildWorkflow: (childArgs: RunChildWorkflowArgs): Promise<ChildWorkflowOutcome> =>
      runChildWorkflow(
        deps,
        platform,
        childArgs,
        resolvedModelOverrides,
        effectiveRunConfig,
        baseBranch,
        opts.claimedByHand === true,
        opts.resolveChildIsolation
      ),
    priorUsage: opts.priorUsage,
    priorNodeSessions: opts.priorNodeSessions,
    // Container runs resolve from the capture like every other run: it is bind-mounted
    // read-only at the SAME absolute path inside the container, so one source-roots
    // value means the same thing on both sides of the boundary.
    workflowSourceRoots: run.workflowSourceRoots,
    observeItemMerge: run.observeItemMerge,
  };
}

/**
 * The run's end observes its item's merge at most once per execution: a completing run
 * before its completion write, so every start that write creates sees the merge, and any
 * other end once its terminal status is written.
 */
function onceObservedMerge(
  deps: WorkflowDeps,
  workflowRun: WorkflowRun,
  config: RunDispatch['prepared']['config']
): () => Promise<void> {
  let observed: Promise<void> | undefined;
  // The env the run's own script nodes reach the forge with: the host's, under the run's
  // prepared env (project config, stored project env, run config and GitHub credential).
  const runEnv = async () => ({ ...process.env, ...config.envVars });
  return () => (observed ??= observeRunItemMerge(deps.store, workflowRun, runEnv));
}

/** A run that ended is observed; one still running or paused is not. */
async function observeMergeAfterEnd(
  deps: WorkflowDeps,
  runId: string,
  observeMerge: () => Promise<void>
): Promise<void> {
  const status = await deps.store.getWorkflowRunStatus(runId).catch((err: unknown) => {
    getLog().warn({ workflowRunId: runId, err }, 'executor.merge_observe_status_read_failed');
    return null;
  });
  if (status !== null && isTerminalRunStatus(status)) await observeMerge();
}

/**
 * End what the run's nodes left running when its execution ends, whoever wrote its status: a
 * pause, or a status another writer set, has no terminal write of this execution to do it.
 * First record a stop an operator requested, unless the execution handed the run to a
 * successor. A hold that cannot be written leaves the run
 * unfenced, and a stop that cannot be recorded leaves it running with its request, so each is
 * logged as an error for the operator; the execution's own outcome stands.
 */
async function endOwnRunAtExit(ownRun: OwnRun, runId: string, handedOff: boolean): Promise<void> {
  try {
    // A run handed to a successor is that successor's to stop.
    if (!handedOff) await ownRun.recordRequestedStop();
  } catch (err) {
    getLog().error(
      {
        workflowRunId: runId,
        err,
        recovery:
          'The run stays running with its stop request. Once its process is gone, abandon it ' +
          '(archon workflow abandon --run <run-id>).',
      },
      'executor.requested_stop_unrecorded'
    );
  }
  try {
    await ownRun.endAtExit();
  } catch (err) {
    getLog().error(
      {
        workflowRunId: runId,
        err,
        recovery:
          "The run's host commands were not confirmed stopped and its hold was not recorded. " +
          "Stop the processes in the run's checkout before another run uses it.",
      },
      'executor.run_hold_failed'
    );
  }
}

// Only an execution that still owns running work may invoke this backstop.
async function failRunLeftRunning(deps: WorkflowDeps, runId: string): Promise<void> {
  const backstopStatus = await deps.store.getWorkflowRunStatus(runId).catch((err: unknown) => {
    // A failed lookup leaves status unknown, not missing or finalized. Preserve the
    // prior result/error rather than guessing a terminal transition from this read.
    getLog().warn(
      {
        workflowRunId: runId,
        operation: 'getWorkflowRunStatus',
        err,
        recovery:
          'The finalization check could not run. Restore store access and inspect the run ' +
          'with archon workflow get <run-id>. After checking ownership, use ' +
          'archon workflow abandon --run <run-id> only if the run should be stopped or discarded.',
      },
      'executor.backstop_status_read_failed'
    );
    return null;
  });
  if (backstopStatus === 'running') {
    getLog().warn({ workflowRunId: runId }, 'executor.backstop_triggered');
    await requireTerminalStatusWrite(
      deps.store.failWorkflowRun(runId, 'Workflow exited without finalizing — see logs', {
        exitReason: 'not_finalized',
      }),
      { workflowRunId: runId, site: 'executor.backstop_fail_failed' }
    );
  }
}

/**
 * The executor releases the scratch of every run it ends or sees ended while executing:
 * a terminal write it did not make (a cooperative cancel, a fan-out cancel) commits while
 * its nodes may still write. They have stopped now. A run released and resumed by another
 * executor names that executor as its owner, so `releaseRunScratch` keeps its scratch
 * while that executor may still run.
 */
async function releaseScratchOnExit(
  deps: WorkflowDeps,
  executed: WorkflowRun,
  deferCleanup?: ExecuteWorkflowOptions['deferScratchCleanup']
): Promise<void> {
  const cleanup = async (): Promise<void> => {
    const run = await deps.store.getWorkflowRun(executed.id).catch((err: unknown) => {
      getLog().warn({ workflowRunId: executed.id, err }, 'executor.exit_scratch_lookup_failed');
      return null;
    });
    if (run && isTerminalRunStatus(run.status)) await releaseRunScratch(run);
  };
  if (deferCleanup) deferCleanup(cleanup);
  else await cleanup();
}

async function releaseResourcesOnExit(
  deps: WorkflowDeps,
  runId: string,
  releaseVerificationImages?: ReleaseVerificationImages
): Promise<void> {
  if (!deps.releaseRunResources) return;
  try {
    const run = await deps.store.getWorkflowRun(runId);
    if (run && isTerminalRunStatus(run.status)) {
      if (releaseVerificationImages)
        await deps.releaseRunResources(runId, releaseVerificationImages);
      else await deps.releaseRunResources(runId);
    }
  } catch (err) {
    getLog().warn({ err, runId }, 'executor.exit_resource_release_failed');
  }
}
