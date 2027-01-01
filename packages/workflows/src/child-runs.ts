import { ISOLATION_ENV_ID_METADATA_KEY } from './schemas/run-metadata';
import { isWorkflowExecutionInterruption } from './execution-interruption';
import { existsSync } from 'fs';
import type { ChildIsolationResolver, ChildIsolationResult } from './child-isolation';
import type { ChildWorkflowOutcome, RunChildWorkflowArgs } from './dag/child-run';
import { childOutcomeFromRun } from './dag/child-run';
import { maskFailureText } from './failure-text';
import type { IWorkflowPlatform, WorkflowDeps } from './deps';
import { executeWorkflow, type ExecuteWorkflowOptions } from './executor';
import type { ResolvedRunModelOverrides } from './model-validation';
import type { JsonValue } from './output-ref';
import { resolveWorkflowName } from './router';
import { checkoutUse } from './store';
import { RUN_AI_CONFIGURATION_METADATA_KEY } from './run-ai-configuration';
import {
  assertRunCredentials,
  prepareRunAiConfiguration,
  type PreparedRunAiConfiguration,
} from './run-preflight';
import { assertRunForgeAccess } from './run-forge-access';
import { hydrateResumableRun, inspectResumableRun } from './run-resume';
import { OUTCOME_UNKNOWN_STOP_METADATA, readLiveUnknownOutcomes } from './unknown-outcome';
import {
  prepareWorkflowSource,
  withCapturedSource,
  type CapturedSourceOwner,
  type PreparedWorkflowSource,
} from './run-source';
import type {
  ResolvedWorkflow,
  WorkflowLoadError,
  WorkflowRun,
  WorkflowSource,
  WorkflowWithSource,
} from './schemas';
import { runFilesRetiredMessage } from './schemas/workflow-run';
import { findWorkflowLoadError } from './schemas/workflow';
import { SUBRUN_METADATA_KEYS } from './schemas';
import {
  checksSettings,
  SETTINGS_CHECKED_METADATA,
  startInputsMetadata,
} from './schemas/given-inputs';
import type { WorkflowRunConfigInput } from './schemas/run-config';
import { requireTerminalStatusWrite } from './terminal-status-write';
import { discoverWorkflowsWithConfig } from './workflow-discovery';
import { resolveCallerInputs } from './workflow-inputs';
import {
  WorkflowSourceUnavailableError,
  isSourceReadFailure,
  isSystemError,
  resolveChildBaseDefinitions,
  resolveChildDiscoveryRoot,
  resolveChildInstalledPacks,
  preparedPackSettings,
  preparedSourceConfigRoot,
  recordedPackSettings,
  runProjectConfigRoot,
  type FrozenPackSettings,
  type InstalledPacksRoot,
} from './workflow-source';
import { withChildDefinitions } from './workflow-source/child-definitions';
import type { BaseRunDefinitions } from './schemas/run-definitions';

/** Depth cap on the `workflow:` sub-run tree (D9). A node nested deeper fails fast. */
const CHILD_WORKFLOW_DEPTH_CAP = 5;

/**
 * A child launch reads its parent's source before the child runs. The parent releases
 * itself only for this typed error; anything else escaping the launch is the child's
 * fault, and the parent's `workflow:` node fails with it.
 */
function parentSourceUnreadable(root: string, error: unknown): unknown {
  if (error instanceof WorkflowSourceUnavailableError || !isSourceReadFailure(error)) return error;
  return new WorkflowSourceUnavailableError(
    isSystemError(error) && typeof error.path === 'string' ? error.path : root,
    error
  );
}

/**
 * A shared-checkout child inherits its parent's base; an isolated child reports the base
 * its worktree was cut from. An unknown cut-from base stays unresolved (`''`) rather than
 * falling through to config that may not describe the reused branch.
 */
function childBaseBranch(
  isolation: ChildIsolationResult | undefined,
  parentBaseBranch: string
): string {
  if (!isolation) return parentBaseBranch;
  return isolation.baseBranch ?? '';
}

/** A phase of a child launch either hands its value on or ends the launch with an outcome. */
type ChildPhase<T> =
  { stopped: false; value: T } | { stopped: true; outcome: ChildWorkflowOutcome };

const proceed = <T>(value: T): ChildPhase<T> => ({ stopped: false, value });

// Ordinary refusals return a failed outcome; failures before a child row exists
// carry an empty childRunId. Lifecycle interruptions escape to the run owner.
function failedOutcome(error: string, childRunId = ''): ChildWorkflowOutcome {
  return { childRunId, status: 'failed', error };
}

function refuse(
  error: string,
  childRunId?: string
): { stopped: true; outcome: ChildWorkflowOutcome } {
  return { stopped: true, outcome: failedOutcome(error, childRunId) };
}

/** Everything one child launch reads, fixed before its first phase runs. */
interface ChildLaunch {
  readonly deps: WorkflowDeps;
  readonly platform: IWorkflowPlatform;
  readonly args: RunChildWorkflowArgs;
  readonly resolvedModelOverrides: ResolvedRunModelOverrides;
  readonly runConfig: WorkflowRunConfigInput | undefined;
  readonly parentBaseBranch: string;
  /** The parent's pass was claimed by an operator's resume by hand. */
  readonly parentClaimedByHand: boolean;
  readonly resolveChildIsolation: ChildIsolationResolver | undefined;
}

interface ChildRunStart {
  readonly opts: ExecuteWorkflowOptions;
  readonly runId: string;
}

/**
 * Start (or resume a failed) child workflow run in-process for a `workflow:` node
 * (#2121 Phase 2). Reuses the FULL executeWorkflow lifecycle for the child —
 * run-record creation, the checkout rule, artifacts, credential/model resolution, resume,
 * terminal output — and returns the child's node-facing outcome.
 *
 * The runtime cycle guard + depth cap live here (include:'s guard is load-time and
 * does not cover runtime targets). The child shares the parent's checkout,
 * which the checkout rule allows along one line of runs.
 * Ordinary failures return a `{ status: 'failed' }` outcome so the calling node
 * fails cleanly rather than the whole DAG throwing. Lifecycle interruptions
 * propagate because the child has no trustworthy terminal outcome to return.
 */
export async function runChildWorkflow(
  deps: WorkflowDeps,
  platform: IWorkflowPlatform,
  args: RunChildWorkflowArgs,
  resolvedModelOverrides: ResolvedRunModelOverrides,
  runConfig: WorkflowRunConfigInput | undefined,
  parentBaseBranch: string,
  parentClaimedByHand: boolean,
  resolveChildIsolation?: ChildIsolationResolver
): Promise<ChildWorkflowOutcome> {
  const launch: ChildLaunch = {
    deps,
    platform,
    args,
    resolvedModelOverrides,
    runConfig,
    parentBaseBranch,
    parentClaimedByHand,
    resolveChildIsolation,
  };
  const held = await heldByUnknownOutcome(launch);
  if (held !== undefined) return held;
  // A child whose files retention retired has no source to run again from; say so before
  // preparing it from its recorded configuration.
  const retired = args.resumeChild && runFilesRetiredMessage(args.resumeChild.run);
  if (retired) return failedOutcome(retired, args.resumeChild?.run.id);
  const parentSource = await readParentSource(launch);
  // Refusals and recursive execution share one owner until adoption or disposal.
  return withCapturedSource(async owner => {
    const source = await captureChildSource(launch, parentSource, owner);
    if (source.stopped) return source.outcome;
    const discovered = await resolveChildWorkflow(launch, source.value);
    if (discovered.stopped) return discovered.outcome;
    const { workflow, source: workflowSource, parseWarnings } = discovered.value;
    const guard = await guardChildAncestry(launch, workflow);
    if (guard.stopped) return guard.outcome;
    const inputs = resolveChildInputs(args, workflow);
    if (inputs.stopped) return inputs.outcome;
    const prepared = await prepareChildAiConfiguration(
      launch,
      workflow,
      inputs.value.inputs,
      source.value
    );
    if (prepared.stopped) return prepared.outcome;
    const placement = await resolveChildPlacement(launch, prepared.value.config);
    if (placement.stopped) return placement.outcome;
    const start = await startChildRun(launch, {
      source: source.value,
      workflow,
      parseWarnings,
      inputs: prepared.value.inputs,
      given: inputs.value.given,
      prepared: prepared.value.config,
      placement: placement.value,
    });
    if (start.stopped) return start.outcome;
    return executeChildRun(launch, owner, {
      workflow,
      source: workflowSource,
      prepared: prepared.value.config,
      cwd: placement.value.cwd,
      start: start.value,
    });
  });
}

/**
 * A child that holds a live unknown outcome is re-driven only by a parent pass an operator
 * resumed by hand; a parent continued by itself gets the child's settled outcome back, as
 * for any terminal child, so its `trigger_rule` or `join` decides. A failed child gets stop
 * reason `outcome_unknown`, so attention lists it, also when its own pass stopped it for
 * another reason. This read settles the common case; the failed child's claim
 * (`resumeFailedChildRun`) refuses one that came to hold an unknown outcome after it.
 */
async function heldByUnknownOutcome({
  deps,
  args,
  parentClaimedByHand,
}: ChildLaunch): Promise<ChildWorkflowOutcome | undefined> {
  const child = args.resumeChild?.run;
  if (child === undefined || parentClaimedByHand) return undefined;
  const live = await readLiveUnknownOutcomes(deps.store, child);
  if (live.length === 0) return undefined;
  if (child.status === 'failed')
    await deps.store.updateWorkflowRun(child.id, { metadata: OUTCOME_UNKNOWN_STOP_METADATA });
  return childOutcomeFromRun(child);
}

interface ParentSource {
  readonly root: string | undefined;
  readonly installedFrom: InstalledPacksRoot | undefined;
  /** Set when the parent's definitions came from the base branch: `root` is its capture. */
  readonly base: { definitions: BaseRunDefinitions; commandFolder: string | undefined } | undefined;
  /** The settings the parent's capture holds, which its child is judged by too. */
  readonly packSettings: FrozenPackSettings | undefined;
}

// A `workflow:` child freezes its own source AT ITS OWN START, from the parent's
// AUTHORING directory rather than the parent's frozen copy of it. Both halves matter:
// taking the bytes now (not at parent start) is what lets an author fix a child
// workflow — removing a gate, say — and have a resumed parent pick the fix up; and
// discovering from the capture rather than from the live directory is what stops the
// child executing one moment's YAML against another moment's scripts.
// Installed packs are the exception: the child takes them from the parent's capture.
// A parent whose definitions came from the base branch has no single authoring directory:
// its child starts from the parent's captured definitions with the parent's execution
// checkout changes laid on top, so a child written or fixed there is still the one run.
// Pack settings are not laid that way: a run that edits its project's settings file must not
// change the rules its child runs under, so the child freezes the parent's captured ones.
async function readParentSource({ args }: ChildLaunch): Promise<ParentSource> {
  try {
    const installedFrom = await resolveChildInstalledPacks(args.parentRun.metadata);
    const base = await resolveChildBaseDefinitions(args.parentRun.metadata);
    const packSettings = recordedPackSettings(args.parentRun.metadata);
    if (base)
      return {
        root: base.projectRoot,
        installedFrom,
        base: { definitions: base.definitions, commandFolder: base.commandFolder },
        packSettings,
      };
    return {
      root: await resolveChildDiscoveryRoot(args.parentRun.metadata),
      installedFrom,
      base: undefined,
      packSettings,
    };
  } catch (err) {
    throw parentSourceUnreadable(args.cwd, err);
  }
}

/**
 * The commit the parent's checkout started at, which the child's layer is measured from.
 * A parent with no recorded start reads from its definitions' commit, which a fresh
 * worktree is cut at.
 */
function parentStart(parentRun: WorkflowRun, definitions: BaseRunDefinitions): string {
  const baseline = parentRun.checkout_baseline;
  return baseline?.kind === 'git' && baseline.commit ? baseline.commit : definitions.commit;
}

async function captureChildSource(
  { deps, args }: ChildLaunch,
  parentSource: ParentSource,
  owner: CapturedSourceOwner
): Promise<ChildPhase<PreparedWorkflowSource>> {
  const sourceRoot = parentSource.root ?? args.cwd;
  const { installedFrom, packSettings } = parentSource;
  const inherited = {
    ...(installedFrom !== undefined ? { installedFrom } : {}),
    ...(packSettings !== undefined ? { packSettings } : {}),
  };
  try {
    const { base } = parentSource;
    const childSource =
      base === undefined || parentSource.root === undefined
        ? await prepareWorkflowSource(deps, { sourceRoot, ...inherited })
        : await withChildDefinitions(
            {
              parentProject: parentSource.root,
              definitions: base.definitions,
              checkout: args.cwd,
              since: parentStart(args.parentRun, base.definitions),
              commandFolder: base.commandFolder,
              loadConfig: deps.loadConfig,
            },
            composed =>
              prepareWorkflowSource(deps, {
                sourceRoot: composed.root,
                origin: args.cwd,
                includeProjectConfig: true,
                definitions: composed.definitions,
                ...inherited,
              })
          );
    owner.hold(childSource);
    return proceed(childSource);
  } catch (err) {
    if (isSourceReadFailure(err)) throw parentSourceUnreadable(sourceRoot, err);
    return refuse(
      `Failed to capture workflow source for sub-run '${args.childWorkflowName}': ${(err as Error).message}`
    );
  }
}

/**
 * The child's workflow as discovery found it, with the scope it came from. Its pack rides
 * the definition, so the child resolves its OWN pack's settings at its start, not the
 * parent's.
 */
async function resolveChildWorkflow(
  { deps, args }: ChildLaunch,
  childSource: PreparedWorkflowSource
): Promise<ChildPhase<WorkflowWithSource>> {
  const { childWorkflowName } = args;
  let childWorkflow: WorkflowWithSource | undefined;
  // Why the child is missing, when discovery refused it (an invalid pack declaration, say).
  let loadError: WorkflowLoadError | undefined;
  try {
    // DELIBERATE AFFORDANCE — do not "fix" this by adding a load-time existence
    // check for `workflow:` targets. Discovery runs HERE, when the node executes,
    // so a run can author a workflow mid-flight and then execute it as a governed
    // child run; a load-time check would compile, pass every existing test, and
    // silently delete that capability. A parent whose definitions came from the base
    // branch keeps it through `withChildDefinitions`, which lays what the run wrote in its
    // checkout on the parent's capture. Recorded in the constitution's case-law table
    // (.archon/workflow-language-constitution.md) and locked by
    // `describe('workflow: late resolution is a deliberate affordance')` in
    // child-runs.late-resolution.test.ts.
    const { workflows, errors } = await discoverWorkflowsWithConfig(
      args.cwd,
      deps.loadConfig,
      childSource.roots,
      // A child of a run accepted before the rule on pack settings goes on as its parent does.
      { admittedRun: args.resumeChild !== undefined || !checksSettings(args.parentRun) }
    );
    const resolved = resolveWorkflowName(
      childWorkflowName,
      workflows.map(w => w.workflow)
    );
    childWorkflow = workflows.find(w => w.workflow === resolved);
    if (!childWorkflow) loadError = findWorkflowLoadError(errors, childWorkflowName);
  } catch (err) {
    if (isSourceReadFailure(err)) throw parentSourceUnreadable(childSource.anchor.root, err);
    return refuse(`Failed to resolve sub-run '${childWorkflowName}': ${(err as Error).message}`);
  }
  if (!childWorkflow) {
    return refuse(
      loadError
        ? `Sub-run workflow '${childWorkflowName}' failed to load: ${loadError.error}`
        : `Unknown sub-run workflow '${childWorkflowName}'.`
    );
  }
  return proceed(childWorkflow);
}

// Cycle guard + depth cap (D9), compared against the RESOLVED canonical name.
// The child's ancestor chain is the parent plus the parent's ancestors; a
// resolved target already in the chain is a cycle.
async function guardChildAncestry(
  { deps, args }: ChildLaunch,
  childWorkflow: ResolvedWorkflow
): Promise<ChildPhase<undefined>> {
  let ancestry: WorkflowRun[];
  try {
    ancestry = [args.parentRun, ...(await deps.store.getRunAncestry(args.parentRun.id))];
  } catch (err) {
    if (isWorkflowExecutionInterruption(err)) throw err;
    return refuse(`Failed to resolve run ancestry for sub-run guard: ${(err as Error).message}`);
  }
  if (ancestry.some(a => a.workflow_name === childWorkflow.name)) {
    return refuse(
      `Sub-run cycle detected: '${childWorkflow.name}' is already an ancestor of this run.`
    );
  }
  if (ancestry.length >= CHILD_WORKFLOW_DEPTH_CAP) {
    return refuse(
      `Sub-run depth cap (${String(CHILD_WORKFLOW_DEPTH_CAP)}) exceeded nesting '${childWorkflow.name}'.`
    );
  }
  return proceed(undefined);
}

// Enforce the RESOLVED child's declared `inputs:` contract (#2470) — the exact
// same resolution `include:` performs at load time, through the same shared
// implementation, so a `with:` map accepted by one surface is accepted by the
// other. It can only run here (not at load time) because the target is resolved
// late by design, so it sits before isolation/worktree creation and before the
// child run row exists: a contract violation must never leave an orphan worktree
// or a doomed child row behind.
function resolveChildInputs(
  { nodeId, inputs, input, childIndex, resumeChild, parentRun }: RunChildWorkflowArgs,
  childWorkflow: ResolvedWorkflow
): ChildPhase<ReturnType<typeof resolveCallerInputs>> {
  try {
    return proceed(
      resolveCallerInputs(
        inputs ?? {},
        childWorkflow,
        `Node '${nodeId}'`,
        `sub-run workflow '${childWorkflow.name}'`,
        // A fan-out item is always the child's message, also when `fan_out.as` names its input.
        { text: input, implied: childIndex !== undefined },
        // A child that resumes was admitted with its values: a refusal now would strand it.
        () => resumeChild === undefined && checksSettings(parentRun)
      )
    );
  } catch (err) {
    return refuse((err as Error).message);
  }
}

async function prepareChildAiConfiguration(
  { deps, args, resolvedModelOverrides, runConfig }: ChildLaunch,
  childWorkflow: ResolvedWorkflow,
  inputs: Record<string, JsonValue>,
  childSource: PreparedWorkflowSource
): Promise<
  ChildPhase<{
    config: PreparedRunAiConfiguration;
    inputs: Record<string, JsonValue>;
  }>
> {
  const { resumeChild } = args;
  const configCwd = resumeChild?.run.working_path ?? args.cwd;
  try {
    const childPrepared = await prepareRunAiConfiguration(deps, childWorkflow, configCwd, {
      configRoot: resumeChild
        ? runProjectConfigRoot(resumeChild.run.metadata, configCwd)
        : preparedSourceConfigRoot(childSource, configCwd),
      codebaseId: args.codebaseId,
      userId: args.userId,
      ...(resumeChild
        ? { continuationRun: resumeChild.run }
        : { aiConfigurationRun: args.parentRun, inheritAiConfiguration: true }),
      modelOverrideLayer: { kind: 'resolved', overrides: resolvedModelOverrides },
      ...(runConfig ? { runConfig } : {}),
    });
    await assertRunCredentials(deps, childPrepared, { cwd: configCwd });
    if (resumeChild) return proceed({ config: childPrepared, inputs });
    // A child run executes on the host; it does not inherit a parent's container.
    const checkedInputs = await assertRunForgeAccess(deps, childWorkflow, childPrepared, {
      cwd: configCwd,
      settings: preparedPackSettings(childSource, configCwd),
      codebaseId: args.codebaseId,
      supplied: inputs,
    });
    return proceed({ config: childPrepared, inputs: checkedInputs });
  } catch (error) {
    return refuse((error as Error).message, resumeChild?.run.id);
  }
}

interface ChildPlacement {
  readonly cwd: string;
  /** Present only when THIS spawn created a fresh isolated worktree — its env id +
   * branch are stamped into the child's metadata (S3; PR-E console grouping reads it). */
  readonly isolationEnv?: ChildIsolationResult;
}

// Resolve the child's execution cwd (slice 2, PR-A). `isolation: 'worktree'`
// runs the child in its own git worktree obtained from the injected resolver.
// A resume whose child run row still exists reuses that row's recorded path
// instead of resolving again; a resume whose child row is GONE (never written,
// or deleted) falls through to the fresh-spawn path and does re-resolve —
// safely, because the identifier is deterministic per (parent, node, index)
// and the env-row write is an upsert (see child-isolation-resolver.ts).
// `inherit` (or undefined) shares the parent's checkout — slice-1 behavior.
// Resolving AFTER the name + cycle guards means a bad reference never leaves an
// orphan worktree behind. The resolver throwing surfaces as a failed outcome
// (never a silent shared-checkout fallback — a parallel write into the shared
// checkout is the exact collision worktree isolation prevents).
async function resolveChildPlacement(
  launch: ChildLaunch,
  childPrepared: PreparedRunAiConfiguration
): Promise<ChildPhase<ChildPlacement>> {
  const { resumeChild, isolation, cwd } = launch.args;
  if (resumeChild) return resumedChildPlacement(launch.args.childWorkflowName, resumeChild.run);
  if (isolation === 'worktree') return isolatedChildPlacement(launch, childPrepared);
  return proceed({ cwd });
}

// Reuse the child's own recorded working_path: its worktree for an isolated
// child, the shared parent checkout for `inherit`. Reaching this branch at all
// means the child row survived, so there is nothing to re-resolve.
function resumedChildPlacement(
  childWorkflowName: string,
  childRun: WorkflowRun
): ChildPhase<ChildPlacement> {
  const priorPath = childRun.working_path;
  // An isolated child's worktree can be pruned by `isolation cleanup`/`complete`
  // between its failure and this resume. Reusing a vanished path would surface as a
  // deep ENOENT mid-run; fail fast with the same guidance the top-level CLI resume
  // gives (`assertResumeCheckoutExists` in the store).
  if (priorPath && !existsSync(priorPath)) {
    return refuse(
      `Cannot resume sub-run '${childWorkflowName}': its working path no longer exists ` +
        `(${priorPath}). The worktree may have been cleaned up — start a fresh run.`,
      childRun.id
    );
  }
  // `working_path` is nullable in the schema, and falling back to the parent's
  // `cwd` here would be the one silent shared-checkout fallback in this launch —
  // for an ISOLATED child that is exactly the concurrent-write collision the
  // isolation was requested to prevent. Unreachable today (every child row is
  // created with a real path, see createChildRun), so this is defense-in-depth:
  // fail loudly rather than resume somewhere the author didn't ask for.
  if (!priorPath) {
    return refuse(
      `Cannot resume sub-run '${childWorkflowName}': its run row has no recorded working ` +
        'path, so the checkout it ran in is unknown — start a fresh run.',
      childRun.id
    );
  }
  return proceed({ cwd: priorPath });
}

async function isolatedChildPlacement(
  { args, resolveChildIsolation }: ChildLaunch,
  childPrepared: PreparedRunAiConfiguration
): Promise<ChildPhase<ChildPlacement>> {
  const { childWorkflowName } = args;
  if (!resolveChildIsolation) {
    return refuse(
      `isolation: 'worktree' on sub-run '${childWorkflowName}' requires an injected ` +
        'child-isolation resolver (available for git-repo codebases run via the CLI or ' +
        "orchestrator). Remove the isolation or use 'inherit' (shared checkout)."
    );
  }
  try {
    const isolationEnv = await resolveChildIsolation.resolve({
      setupEnvironment: childPrepared.config,
      parentRun: args.parentRun,
      nodeId: args.nodeId,
      childIndex: args.childIndex,
      codebaseId: args.codebaseId,
    });
    return proceed({ cwd: isolationEnv.cwd, isolationEnv });
  } catch (err) {
    // The resolver already classified + logged the failure (child-isolation-resolver);
    // prepend the sub-run context for the node-facing outcome.
    return refuse(
      `Failed to create isolated worktree for sub-run '${childWorkflowName}': ${(err as Error).message}`
    );
  }
}

interface ChildRunPlan extends Pick<WorkflowWithSource, 'workflow' | 'parseWarnings'> {
  readonly source: PreparedWorkflowSource;
  readonly inputs: Record<string, JsonValue>;
  /** The names in `inputs` that the parent gave, by `with:` or as the message. */
  readonly given: readonly string[];
  readonly prepared: PreparedRunAiConfiguration;
  readonly placement: ChildPlacement;
}

// Create the child run row (fresh) or hydrate the failed one (resume path).
// Every child receives the resolver so a NESTED grandchild `workflow:` node can
// also request its own worktree (nesting is first-class up to the depth cap) — the
// recursive executeWorkflow otherwise has no resolver and would fail-fast. (The
// sibling `container:` context has the same non-propagation gap today; out of scope
// for this PR, but noted so it isn't mistaken for intentional.)
async function startChildRun(
  launch: ChildLaunch,
  plan: ChildRunPlan
): Promise<ChildPhase<ChildRunStart>> {
  const { resumeChild } = launch.args;
  try {
    if (!resumeChild) return proceed(await createChildRun(launch, plan));
    if (resumeChild.kind === 'failed') {
      return proceed(await resumeFailedChildRun(launch, resumeChild.run, plan));
    }
    return proceed(await recoverCancelledChildRun(launch, resumeChild.run, plan));
  } catch (err) {
    if (isWorkflowExecutionInterruption(err)) throw err;
    return refuse(
      `Failed to create sub-run '${launch.args.childWorkflowName}': ${(err as Error).message}`
    );
  }
}

function inheritedChildOptions(
  { args, resolveChildIsolation }: ChildLaunch,
  childSource: PreparedWorkflowSource
): Pick<ExecuteWorkflowOptions, 'codebaseId' | 'resolveChildIsolation' | 'preparedSource'> {
  return { codebaseId: args.codebaseId, resolveChildIsolation, preparedSource: childSource };
}

async function resumeFailedChildRun(
  launch: ChildLaunch,
  childRun: WorkflowRun,
  plan: ChildRunPlan
): Promise<ChildRunStart> {
  // A parent continued by itself claims the child as an automatic continuation, so the
  // store refuses it if the child holds an unknown outcome by the time of the claim.
  const hydrated = await hydrateResumableRun(
    launch.deps,
    childRun,
    launch.parentClaimedByHand ? undefined : { kind: 'redrive' },
    checkoutUse(plan.workflow)
  );
  return {
    opts: { ...hydrated, ...inheritedChildOptions(launch, plan.source) },
    runId: hydrated.preCreatedRun.id,
  };
}

async function recoverCancelledChildRun(
  launch: ChildLaunch,
  childRun: WorkflowRun,
  plan: ChildRunPlan
): Promise<ChildRunStart> {
  const { deps } = launch;
  const inspection = await inspectResumableRun(deps, childRun);
  // `restoreRunState` decides which rows survive, as it does for a hydrated resume.
  const priorNodeSessions = await deps.store.listWorkflowRunNodeSessions(childRun.id);
  const preCreatedRun = await deps.store.recoverCancelledFanOutRun(
    childRun.id,
    checkoutUse(plan.workflow)
  );
  return {
    opts: {
      preCreatedRun,
      priorCompletedNodes: inspection.priorCompletedNodes,
      priorUsage: inspection.priorUsage,
      priorNodeSessions,
      claimedByHand: launch.parentClaimedByHand,
      ...inheritedChildOptions(launch, plan.source),
    },
    runId: preCreatedRun.id,
  };
}

async function createChildRun(launch: ChildLaunch, plan: ChildRunPlan): Promise<ChildRunStart> {
  const { deps, args, runConfig, parentBaseBranch } = launch;
  const { isolationEnv } = plan.placement;
  const childRun = await deps.store.createWorkflowRun({
    // The id its capture is already filed under (see prepareWorkflowSource).
    id: plan.source.runId,
    workflow_name: plan.workflow.name,
    origin: args.parentRun.origin ?? undefined,
    codebase_id: args.codebaseId,
    user_message: args.input,
    working_path: plan.placement.cwd,
    parent_run_id: args.parentRun.id,
    metadata: childRunMetadata(args, plan),
  });
  return {
    opts: {
      preCreatedRun: childRun,
      parseWarnings: plan.parseWarnings,
      ...inheritedChildOptions(launch, plan.source),
      ...(runConfig ? { runConfig } : {}),
      resolvedBaseBranch: childBaseBranch(isolationEnv, parentBaseBranch),
      ...(isolationEnv
        ? { worktreeEnvId: isolationEnv.envId, creationWarnings: isolationEnv.creationWarnings }
        : {}),
      ...(isolationEnv?.cutFromCommit !== undefined
        ? { cutFromCommit: isolationEnv.cutFromCommit }
        : {}),
    },
    runId: childRun.id,
  };
}

function childRunMetadata(
  { nodeId, childIndex, itemHash, parentRun }: RunChildWorkflowArgs,
  { prepared, inputs, given, placement }: ChildRunPlan
): Record<string, unknown> {
  return {
    [RUN_AI_CONFIGURATION_METADATA_KEY]: prepared.aiConfigurationSnapshot,
    [SUBRUN_METADATA_KEYS.parentNodeId]: nodeId,
    // Fan-out instance index (slice 2, PR-C) — stamped only for a fan-out child so
    // parent resume can re-key the ordered instance set by index (findChildRuns is
    // started_at-ordered, which ≠ items order under max_parallel concurrency). A
    // single (non-fan-out) child carries no child_index. The item-content hash rides
    // alongside so resume can WARN on a non-deterministic producer (same index, new item).
    ...(childIndex !== undefined ? { [SUBRUN_METADATA_KEYS.childIndex]: childIndex } : {}),
    ...(itemHash !== undefined ? { [SUBRUN_METADATA_KEYS.fanOutItemHash]: itemHash } : {}),
    // Named inputs (#2470): the CONTRACT-RESOLVED `with:` map (declared defaults
    // applied), stamped at spawn. The child's own run start layers its pack's settings
    // under it and rewrites the row's inputs with the result, which a cold resume reads.
    ...startInputsMetadata(inputs, given),
    ...(checksSettings(parentRun) ? SETTINGS_CHECKED_METADATA : {}),
    ...(placement.isolationEnv ? childIsolationMetadata(placement.isolationEnv) : {}),
  };
}

// Record the child's own worktree env + branch (mirrors the container path's
// isolation_env_id) so `isolation list` correlation + PR-E console grouping
// can find it. Absent for `inherit`/shared-checkout children.
function childIsolationMetadata(isolationEnv: ChildIsolationResult): Record<string, unknown> {
  return {
    [ISOLATION_ENV_ID_METADATA_KEY]: isolationEnv.envId,
    ...(isolationEnv.ownedWorktree ? { owned_worktree: isolationEnv.ownedWorktree } : {}),
    branch_name: isolationEnv.branchName,
  };
}

interface ChildExecution {
  readonly workflow: ResolvedWorkflow;
  /** The child's discovery scope, recorded on its dispatch like a top-level run's. */
  readonly source: WorkflowSource;
  readonly prepared: PreparedRunAiConfiguration;
  readonly cwd: string;
  readonly start: ChildRunStart;
}

// Run the child in-process (reuses the whole lifecycle) in its resolved cwd
// (its own worktree when isolated, else the parent's checkout). Its terminal
// output + cost + tokens land in the child run metadata on completion.
async function executeChildRun(
  { deps, platform, args, resolvedModelOverrides }: ChildLaunch,
  owner: CapturedSourceOwner,
  { workflow, source, prepared, cwd, start }: ChildExecution
): Promise<ChildWorkflowOutcome> {
  const { resumeChild, childWorkflowName } = args;
  try {
    await executeWorkflow(
      deps,
      platform,
      args.conversationId,
      cwd,
      workflow,
      args.input,
      args.parentRun.origin ?? undefined,
      {
        ...start.opts,
        source,
        ...(resumeChild ? {} : { preparedAiConfiguration: prepared }),
        capturedSourceOwner: owner,
        modelOverrideLayer: { kind: 'resolved', overrides: resolvedModelOverrides },
      }
    );

    // Read the child back for the node-facing outcome (status + summary + cost +
    // tokens). Works for synchronous completion AND a child paused at its gate.
    const finalChild = await deps.store.getWorkflowRun(start.runId);
    if (!finalChild) {
      return failedOutcome('Child run row disappeared after execution.', start.runId);
    }
    return childOutcomeFromRun(finalChild);
  } catch (err) {
    if (isWorkflowExecutionInterruption(err)) throw err;

    // Ordinary setup/read-back failures fail the child's node. Lifecycle interruptions
    // escape: compensation cannot establish a terminal outcome.
    //
    // Wedge guard: a throw in executeWorkflow's early setup (config load, token
    // resolution) fires before the child is claimed and before the executor's own
    // failure handling, stranding the pre-created child at 'pending', a non-terminal
    // row that holds its checkout. Fail it here with its own reason, so a resumed parent
    // re-drives a failed child as it would any other. A child that left 'pending' was
    // claimed, and the executor that claimed it already failed it with its own error;
    // otherwise it settled (a read-back failure can follow a pause). Either way
    // `pendingOnly` leaves it alone.
    const reason = maskFailureText((err as Error).message);
    await requireTerminalStatusWrite(
      deps.store.failWorkflowRun(start.runId, reason, { pendingOnly: true }),
      { workflowRunId: start.runId, site: 'executor.child_setup_failed' }
    );
    return failedOutcome(`Sub-run '${childWorkflowName}' errored: ${reason}`, start.runId);
  }
}
