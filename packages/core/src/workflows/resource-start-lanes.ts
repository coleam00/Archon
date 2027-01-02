/**
 * Where an admitted resource start works: in place, in a container (a folder project), in a worktree of its own (cut fresh, on
 * an explicit branch's reusable checkout, or at a pull request's head: `pr_head`), or in the
 * checkout another run handed it (`checkout_handoff`). Preparation picks the lane and
 * admission keys it; this lays it out when the run starts.
 */
import {
  commitOf,
  getCurrentBranchStrict,
  toBranchName,
  toRepoPath,
  toWorktreePath,
  type BranchName,
} from '@archon/git';
import { refusePromisedCheckout, type IsolationEnvironmentRow } from '@archon/isolation/types';
import {
  dockerPreflight,
  getIsolationProvider,
  IsolationFailure,
  readWorktreeBaseBranch,
  refuseMissingStartPoint,
  refuseUnappliedStartPoint,
  recordWorktreeAdoption,
  type IsolationRequest,
  type WorktreeSetupExecutor,
} from '@archon/isolation';
import {
  readAsksCheckout,
  type ResourceStartBindingIntent,
  readCheckoutHandoff,
  readPrHead,
  readResourceStartReceiptId,
  startCause,
  type CheckoutHandoff,
  type CheckoutHandoffRunMetadata,
  type PreparedWorkflowLaunch,
} from '@archon/workflows/schemas/resource-start';
import type { ExecuteWorkflowOptions } from '@archon/workflows/executor';
import { assertContainerStartable } from '@archon/workflows/start-refusal';
import type { ResolvedWorkflow } from '@archon/workflows/schemas/workflow';
import type { OwnedWorktree, WorkflowRun } from '@archon/workflows/schemas/workflow-run';
import { resolveRecordedRunSource, runProjectConfigRoot } from '@archon/workflows/workflow-source';
import { adoptRegisteredWorktree, resolveWorkflowAdoption } from '../operations/workflow-adoption';
import type { ContainerConfig } from '../config/config-types';
import type { Codebase } from '../schemas/codebase';
import { explainWorktreeLink } from '../services/worktree-link';
import { askingWorktreeGone } from './asks-settled';
import type { WorkflowHost } from './host-store';
import {
  createRegisteredWorktree,
  type RegisteredWorktree,
  type RegisteredWorktreeInput,
} from './registered-worktree';
import { readRemoteAs, type RemoteReadIdentity } from './remote-read';
import { StartRefusedError } from './start-refused-error';
import { ensureIsolationConfigured } from './worktree-setup';
import {
  containerRunOptions,
  prepareRunContainer,
  resolveContainerBackendConfig,
  runsInContainer,
  type RunContainer,
} from './run-container';

/**
 * The lane of a start on another run's checkout. A stage that mutates its checkout
 * continues on the hand-off's branch, so admission keys it by that branch and two never
 * work in it at once. A read-only stage gets its own checkout on a generated branch cut at
 * the hand-off's commit, so checks run beside each other and cannot move the branch. A start
 * that already knows its lane (`recorded`, from its continuation: `startLaunchFields`) takes that one.
 */
export function handoffIsolation(
  handoff: CheckoutHandoff,
  workflow: ResolvedWorkflow,
  codebase: Codebase,
  recorded?: CheckoutHandoffRunMetadata['lane']
): {
  isolation: PreparedWorkflowLaunch['execution']['isolation'];
  lane: CheckoutHandoffRunMetadata['lane'];
} {
  assertWorktreeStart(workflow, codebase, `run '${handoff.runId}''s checkout`);
  const lane = recorded ?? (workflow.mutates_checkout === false ? 'copy' : 'continue');
  return lane === 'copy'
    ? { isolation: { kind: 'worktree', fromBranch: handoff.commit }, lane }
    : { isolation: { kind: 'worktree', branch: handoff.branch }, lane };
}

/**
 * The lane of a binding start that names no checkout, refused before admission when it is
 * known to fail. A folder project runs in a container when the start, the workflow or the
 * config asks for it (`runsInContainer`); a git project's container settings are not read,
 * as on the CLI, and an explicit container is refused. A start for a conversation that would
 * cut a worktree of its own works in the conversation's checkout instead, when it has one
 * (`conversationWorktree`).
 */
export async function bindingIsolation(
  host: Pick<WorkflowHost, 'deps' | 'records'>,
  intent: Pick<ResourceStartBindingIntent, 'launch' | 'startOverrides'>,
  workflow: ResolvedWorkflow,
  codebase: Codebase
): Promise<PreparedWorkflowLaunch['execution']['isolation']> {
  const override = intent.startOverrides?.container;
  if (codebase.kind !== 'folder' && override === true)
    throw new StartRefusedError(
      `Container isolation is for folder projects; project '${codebase.name}' is a git project.`
    );
  // A config that does not load may carry the container policy, so it fails the start.
  const config =
    codebase.kind === 'folder' ? await host.deps.loadConfig(codebase.default_cwd) : undefined;
  const inContainer = config !== undefined && runsInContainer(override, workflow, config);
  const resolved = resolveBindingIsolation(
    intent.launch.isolation,
    workflow,
    codebase,
    inContainer
  );
  const conversation = intent.startOverrides?.conversation;
  const isolation =
    intent.launch.isolation.kind === 'default' &&
    resolved.kind === 'worktree' &&
    conversation !== undefined
      ? ((await conversationWorktree(host, conversation, codebase)) ?? resolved)
      : resolved;
  await assertLaneStartable(isolation, workflow, codebase, config);
  return isolation;
}

/**
 * The worktree lane of the checkout conversation `conversationId` is bound to in `codebase`
 * (the drain binds a run's checkout to its conversation once it starts), named by its branch
 * so admission keeps two starts out of it at once and execution reuses it
 * (`adoptBranchWorktree`). Undefined when the conversation is on another project or its
 * checkout is not a healthy worktree on a branch: the start then cuts its own.
 */
async function conversationWorktree(
  host: Pick<WorkflowHost, 'records'>,
  conversationId: string,
  codebase: Codebase
): Promise<WorktreeLaneSpec | undefined> {
  const conversation = await host.records.conversations.getConversationById(conversationId);
  if (conversation?.codebase_id !== codebase.id || !conversation.isolation_env_id) return undefined;
  const env = await host.records.isolation.getById(conversation.isolation_env_id);
  if (
    env?.status !== 'active' ||
    env.provider !== 'worktree' ||
    env.codebase_id !== codebase.id ||
    !env.branch_name
  )
    return undefined;
  ensureIsolationConfigured();
  if (!(await getIsolationProvider().healthCheck(env.working_path))) return undefined;
  return { kind: 'worktree', branch: env.branch_name };
}

/** Reconcile the requested isolation with the workflow's pin and the project kind. */
function resolveBindingIsolation(
  requested: ResourceStartBindingIntent['launch']['isolation'],
  workflow: ResolvedWorkflow,
  codebase: Codebase,
  inContainer: boolean
): PreparedWorkflowLaunch['execution']['isolation'] {
  const pinned = workflow.worktree?.enabled;
  if (requested.kind === 'in-place' && pinned === true) {
    throw new StartRefusedError(`Workflow '${workflow.name}' requires worktree isolation.`);
  }
  if (requested.kind === 'worktree' && pinned === false) {
    throw new StartRefusedError(`Workflow '${workflow.name}' requires in-place execution.`);
  }
  const wantsWorktree =
    requested.kind === 'worktree' ||
    (requested.kind === 'default' && codebase.kind !== 'folder' && pinned !== false);
  if (codebase.kind === 'folder' && (wantsWorktree || pinned === true)) {
    throw new StartRefusedError(
      `Folder project '${codebase.name}' does not support worktree isolation.`
    );
  }
  if (wantsWorktree)
    return { ...(requested.kind === 'worktree' ? requested : {}), kind: 'worktree' };
  return { kind: inContainer ? 'container' : 'in-place' };
}

/**
 * Refuse a start on a checkout it is given (`what`: another run's, or a pull request's
 * head) when it would have no git worktree to work in.
 */
export function assertWorktreeStart(
  workflow: ResolvedWorkflow,
  codebase: Codebase,
  what: string
): void {
  if (codebase.kind === 'folder')
    throw new StartRefusedError(
      `Folder project '${codebase.name}' has no git checkout to start on ${what}.`
    );
  if (workflow.worktree?.enabled === false)
    throw new StartRefusedError(
      `Workflow '${workflow.name}' runs in place, so it cannot start on ${what}.`
    );
}

/**
 * Refuse, before admission, a lane that is already known to fail, so it never takes a slot
 * or records a run: a workflow that cannot run in a container, a container this host cannot
 * run (no reachable Docker daemon, or no runner image), or a worktree whose start point names
 * no commit, whether its branch is reused or cut. The remote and the base are settled already:
 * the definitions read, which comes first, refused the start if either could not be used
 * (`resolveDefinitionsBase`). Left to the run is what can change while it waits, such as who
 * holds its branch, and its setup commands.
 */
export async function assertLaneStartable(
  lane: PreparedWorkflowLaunch['execution']['isolation'],
  workflow: ResolvedWorkflow,
  codebase: Codebase,
  config: { container?: ContainerConfig } | undefined
): Promise<void> {
  if (lane.kind === 'container') {
    assertContainerStartable(workflow);
    return dockerPreflight(resolveContainerBackendConfig(config?.container).image);
  }
  if (lane.kind === 'worktree' && lane.fromBranch)
    await refuseMissingStartPoint(toRepoPath(codebase.default_cwd), lane.fromBranch);
}

/**
 * The healthy registered worktree a named branch reuses, whichever start created it, or
 * undefined when there is none and the lane cuts one. Refuses one the checkout lease says is promised to another start (open
 * asks or waits, or a start handed it), read on the hand-off arm alone so a run also holding
 * it does not hide it. Refuses one whose HEAD is not that branch (another branch, detached,
 * or a ref outside refs/heads), and one whose history lacks the lane's `fromBranch`: nodes
 * would otherwise run on the wrong branch or base. Only reads; the operator owns the checkout.
 */
async function reusableBranchWorktree(
  host: WorkflowHost,
  branch: string,
  fromBranch: string | undefined,
  codebase: Codebase
): Promise<IsolationEnvironmentRow | undefined> {
  const existing = await host.records.isolation.findActiveByBranchName(codebase.id, branch);
  if (!existing || !(await getIsolationProvider().healthCheck(existing.working_path)))
    return undefined;
  refusePromisedCheckout(
    existing.working_path,
    await host.records.isolation.readCheckoutHolder(existing.id, { handoffOnly: true })
  );
  const worktreePath = toWorktreePath(existing.working_path);
  const actualBranch = await getCurrentBranchStrict(worktreePath).catch(async (error: unknown) => {
    throw await explainWorktreeLink(error, worktreePath, codebase);
  });
  if (actualBranch !== branch) {
    throw new IsolationFailure(
      'adoption_refused',
      `Cannot reuse worktree at '${existing.working_path}': expected branch ` +
        `'${branch}', found '${actualBranch ?? 'detached HEAD'}'.`
    );
  }
  if (fromBranch) {
    await refuseUnappliedStartPoint(
      toRepoPath(codebase.default_cwd),
      worktreePath,
      branch,
      fromBranch
    );
  }
  return existing;
}

type WorktreeLaneSpec = Extract<
  PreparedWorkflowLaunch['execution']['isolation'],
  { kind: 'worktree' }
>;

interface WorktreeLane {
  cwd: string;
  envId: string;
  cutFromCommit?: string;
  resolvedBaseBranch?: string;
  ownedWorktree?: OwnedWorktree;
  /** What creating the worktree left for the operator; empty for a reused one. */
  creationWarnings: readonly string[];
}

function createdLane(created: RegisteredWorktree): WorktreeLane {
  const { env, envId, ownedWorktree, cutFromCommit, resolvedBaseBranch, creationWarnings } =
    created;
  return {
    cwd: env.workingPath,
    envId,
    ...(ownedWorktree ? { ownedWorktree } : {}),
    ...(cutFromCommit !== undefined ? { cutFromCommit } : {}),
    ...(resolvedBaseBranch !== undefined ? { resolvedBaseBranch } : {}),
    creationWarnings,
  };
}

/** A named branch names one reusable checkout, so repeated starts share it. */
async function adoptBranchWorktree(
  host: WorkflowHost,
  lane: WorktreeLaneSpec,
  codebase: Codebase
): Promise<WorktreeLane | undefined> {
  if (!lane.branch) return undefined;
  // Read again at execution: the hand-off may have been promised after admission.
  const existing = await reusableBranchWorktree(host, lane.branch, lane.fromBranch, codebase);
  if (!existing) return undefined;
  await recordWorktreeAdoption(host.records.isolation, existing, codebase.default_cwd);
  const resolvedBaseBranch = readWorktreeBaseBranch(existing.metadata);
  return {
    cwd: existing.working_path,
    envId: existing.id,
    resolvedBaseBranch,
    creationWarnings: [],
  };
}

/** The base commit a run's definitions were captured at; see `IsolationRequest.startCommit`. */
type StartCommit = { commit: string; branch: BranchName };

/**
 * Where a fresh worktree's cut comes from besides the lane's `fromBranch`: the commit the
 * run's definitions were captured at, or the pull-request head the lane names, which the
 * cut fetches when it is not here yet. `landing` is the item's branch when that is the base.
 */
type LaneCut = Pick<IsolationRequest, 'startCommit' | 'prHead' | 'landing'>;

/** Reads the remote as the run's user (`landingLane`). Required, so no lane reads as the host. */
type RemoteIdentity = () => Promise<RemoteReadIdentity>;

function worktreeLaneRequest(
  lane: WorktreeLaneSpec,
  codebase: Codebase,
  identifier: string,
  cut: LaneCut & Pick<IsolationRequest, 'remoteEnv'>,
  configRoot: string
): RegisteredWorktreeInput['request'] {
  const fromBranch = lane.fromBranch ? toBranchName(lane.fromBranch) : undefined;
  const defaultBranch = codebase.default_branch?.trim();
  return {
    identifier: lane.branch ?? identifier,
    taskBranch:
      lane.branch || fromBranch
        ? {
            kind: 'new',
            ...(lane.branch ? { branch: toBranchName(lane.branch) } : {}),
            ...(fromBranch ? { fromBranch } : {}),
          }
        : undefined,
    baseBranch: defaultBranch ? toBranchName(defaultBranch) : undefined,
    baseOverride: lane.baseOverride ? toBranchName(lane.baseOverride) : undefined,
    ...cut,
    codebaseId: codebase.id,
    project: codebase,
    canonicalRepoPath: toRepoPath(codebase.default_cwd),
    configRoot,
    description: `Resource start: ${identifier}`,
  };
}

async function worktreeLane(
  host: WorkflowHost,
  lane: WorktreeLaneSpec,
  codebase: Codebase,
  identifier: string,
  platformType: string,
  userId: string | undefined,
  setupExecutor: WorktreeSetupExecutor,
  cut: LaneCut,
  remoteIdentity: RemoteIdentity,
  configRoot: string
): Promise<WorktreeLane> {
  ensureIsolationConfigured();
  const adopted = await adoptBranchWorktree(host, lane, codebase);
  if (adopted) return adopted;
  // Resolved here, not before: a reused checkout reads no remote, and resolving can fail.
  const created = await readRemoteAs(await remoteIdentity(), remoteEnv =>
    createRegisteredWorktree(host.records.isolation, {
      request: worktreeLaneRequest(lane, codebase, identifier, { ...cut, remoteEnv }, configRoot),
      setupExecutor,
      createdByPlatform: platformType,
      ...(userId ? { createdByUserId: userId } : {}),
    })
  );
  return createdLane(created);
}

/**
 * Refuse a hand-off whose branch is gone or moved off the commit the source run ended on.
 * Both lanes check it: a `copy` would otherwise start on a commit its branch has left.
 */
async function assertBranchAtHandoff(codebase: Codebase, handoff: CheckoutHandoff): Promise<void> {
  // Every worktree of a repository shares its branch refs, so the tip read in the
  // repository is the one a reused worktree has checked out.
  let tip: string | undefined;
  try {
    tip = await commitOf(toRepoPath(codebase.default_cwd), `refs/heads/${handoff.branch}`);
  } catch (error) {
    throw new Error(
      `Branch '${handoff.branch}' that run '${handoff.runId}' handed on could not be read: ${(error as Error).message}; its hand-off is refused.`,
      { cause: error }
    );
  }
  if (tip === undefined)
    throw new Error(
      `Branch '${handoff.branch}' that run '${handoff.runId}' handed on names no commit; its hand-off is refused.`
    );
  if (tip !== handoff.commit)
    throw new Error(
      `Branch '${handoff.branch}' is at ${tip.slice(0, 12)} but run '${handoff.runId}' ended at ${handoff.commit.slice(0, 12)}; its hand-off is refused.`
    );
}

/**
 * Lay out a `continue` hand-off: the worktree the source run left, or its branch checked
 * out again when that worktree is gone. Refused when the branch is gone or has moved off
 * the commit the source run ended on, so a start never runs on work it was not handed and
 * never falls back to the base branch. The branch is not this run's generated one, so its
 * end never removes the checkout; `archon isolation cleanup` does, as for `--adopt`.
 */
async function continueLane(
  host: WorkflowHost,
  handoff: CheckoutHandoff,
  codebase: Codebase,
  platformType: string,
  userId: string | undefined,
  setupExecutor: WorktreeSetupExecutor,
  remoteIdentity: RemoteIdentity,
  configRoot: string
): Promise<WorktreeLane> {
  ensureIsolationConfigured();
  const { lane } = await resolveWorkflowAdoption({
    adoptedRunId: handoff.runId,
    deps: {
      getRun: id => host.deps.store.getWorkflowRun(id),
      findEnvironmentByPath: (...args) =>
        host.records.isolation.findLatestByCodebaseAndWorkingPath(...args),
    },
    codebaseId: codebase.id,
    codebasePath: codebase.default_cwd,
    codebaseKind: codebase.kind,
  });
  if (lane.kind === 'in-place')
    throw new Error(`Run '${handoff.runId}' ran in place, so it left no checkout to continue.`);
  if (lane.kind === 'fresh-worktree')
    throw new Error(
      `Run '${handoff.runId}' released its worktree and branch, so it left no checkout to continue.`
    );
  // A newer environment at the same path can be on another branch.
  const branch =
    lane.kind === 'reuse-worktree' ? lane.environment.branch_name : lane.taskBranch.branch;
  if (branch !== handoff.branch)
    throw new Error(
      `Run '${handoff.runId}' handed on branch '${handoff.branch}', but its checkout is now on '${branch ?? 'no branch'}'; its hand-off is refused.`
    );
  await assertBranchAtHandoff(codebase, handoff);
  if (lane.kind === 'reuse-worktree') {
    const env = await adoptRegisteredWorktree(host.records.isolation, lane, codebase.default_cwd);
    return {
      cwd: env.working_path,
      envId: env.id,
      resolvedBaseBranch: readWorktreeBaseBranch(env.metadata),
      creationWarnings: [],
    };
  }
  const created = await readRemoteAs(await remoteIdentity(), remoteEnv =>
    createRegisteredWorktree(host.records.isolation, {
      request: {
        identifier: handoff.branch,
        taskBranch: lane.taskBranch,
        codebaseId: codebase.id,
        project: codebase,
        canonicalRepoPath: toRepoPath(codebase.default_cwd),
        configRoot,
        remoteEnv,
        description: `Resource start: continue run ${handoff.runId}`,
      },
      setupExecutor,
      createdByPlatform: platformType,
      ...(userId ? { createdByUserId: userId } : {}),
    })
  );
  return createdLane(created);
}

/**
 * A start its asks' answers caused takes the asking run's checkout only while the worktree
 * that holds it is still there: settling checked it, and a start that runs later checks it
 * again, so neither lane recreates it from the branch. Other hand-offs may recreate it.
 */
async function assertAskingWorktree(
  host: WorkflowHost,
  run: Pick<WorkflowRun, 'metadata'>
): Promise<void> {
  const receiptId = readResourceStartReceiptId(run.metadata);
  const receipt = receiptId ? await host.deps.store.getStartReceipt(receiptId) : null;
  const cause = receipt ? startCause(receipt) : null;
  if (cause?.kind !== 'asks_settled') return;
  const asking = await host.deps.store.getWorkflowRun(cause.runId);
  const recorded = asking ? readAsksCheckout(asking) : undefined;
  const gone =
    recorded === undefined || !('handoff' in recorded)
      ? `run '${cause.runId}', which left the asks, no longer records the checkout it handed on`
      : askingWorktreeGone(cause.runId, recorded);
  if (gone !== undefined)
    throw new Error(
      `${gone}; its hand-off is refused. Run '${asking?.workflow_name ?? 'the asking workflow'}' again on the item.`
    );
}

/** Where a run works. The worktree fields are absent for an in-place or container run. */
export interface ExecutionLane extends Partial<WorktreeLane> {
  cwd: string;
  /** The container a container lane runs in; the engine settles it when the run ends. */
  container?: RunContainer;
}

/** What the engine learns about the checkout from the lane its run was placed in. */
export function executionLaneOptions(
  lane: ExecutionLane,
  workflow: Pick<ResolvedWorkflow, 'container'>
): Pick<
  ExecuteWorkflowOptions,
  | 'ownedWorktree'
  | 'worktreeEnvId'
  | 'cutFromCommit'
  | 'resolvedBaseBranch'
  | 'creationWarnings'
  | 'execContext'
  | 'container'
> {
  // A container's env id names a container, not a worktree at `cwd`: no `worktreeEnvId`.
  if (lane.container) return containerRunOptions(lane.container, workflow);
  return {
    ownedWorktree: lane.ownedWorktree,
    // Set only for a worktree lane: the registered environment whose checkout is `cwd`.
    worktreeEnvId: lane.envId,
    ...(lane.cutFromCommit !== undefined ? { cutFromCommit: lane.cutFromCommit } : {}),
    resolvedBaseBranch: lane.resolvedBaseBranch,
    creationWarnings: lane.creationWarnings,
  };
}

/**
 * Lay out a container lane: a container over the run's frozen source, which preparation
 * already moved to its final path. The container mounts the folder at the same absolute
 * path, so its cwd is the folder root, read from the backend rather than assumed.
 */
async function containerLane(
  host: WorkflowHost,
  run: Pick<WorkflowRun, 'id' | 'metadata' | 'files_retired_at'>,
  codebase: Codebase
): Promise<ExecutionLane> {
  const source = await resolveRecordedRunSource(run);
  if (!source) throw new Error(`Container run '${run.id}' records no workflow source to mount.`);
  const { backend, prepared } = await prepareRunContainer(host, codebase, {
    runId: run.id,
    sourceRoot: source.anchor.root,
  });
  const { cwd, envId, execContext, overlayMode } = prepared;
  if (envId === undefined) throw new Error(`Container run '${run.id}' got no environment id.`);
  // No lane `envId`: that names a worktree, and the conversation keeps none for a container.
  return { cwd, container: { backend, envId, execContext, overlayMode } };
}

/** Lay out the lane an admitted run was prepared with. */
export async function executionLane(
  host: WorkflowHost,
  input: {
    run: Pick<WorkflowRun, 'id' | 'workflow_name' | 'user_id' | 'metadata' | 'files_retired_at'>;
    lane: PreparedWorkflowLaunch['execution']['isolation'];
    /** Cut a fresh worktree here; a hand-off lane ignores it. */
    startCommit?: StartCommit;
    /**
     * The item's landing branch when it is the run's base (`landingLane`). Required, because
     * `lane` then names no base: a caller that left it out would cut from the default one.
     */
    landing: BranchName | undefined;
    remoteIdentity: RemoteIdentity;
    codebase: Codebase;
    /** The prepared cwd, where an in-place run works. */
    cwd: string;
    platformType: string;
    setupExecutor: WorktreeSetupExecutor;
  }
): Promise<ExecutionLane> {
  const { run, lane, codebase, platformType, setupExecutor, remoteIdentity } = input;
  const userId = run.user_id ?? undefined;
  const handoff = readCheckoutHandoff(run);
  if (handoff) await assertAskingWorktree(host, run);
  const configRoot = runProjectConfigRoot(run.metadata, codebase.default_cwd);
  if (handoff?.lane === 'continue')
    return continueLane(
      host,
      handoff,
      codebase,
      platformType,
      userId,
      setupExecutor,
      remoteIdentity,
      configRoot
    );
  if (handoff?.lane === 'copy') await assertBranchAtHandoff(codebase, handoff);
  if (lane.kind === 'in-place') return { cwd: input.cwd };
  if (lane.kind === 'container') return containerLane(host, run, codebase);
  // A pull-request head is checked out detached at the commit preparation read and recorded,
  // in a worktree of the run's own, so concurrent starts on one pull request never share one.
  const prHead = readPrHead(run);
  const cut = prHead
    ? { prHead: { commit: prHead.commit, ref: prHead.ref } }
    : handoff || !input.startCommit
      ? {}
      : { startCommit: input.startCommit };
  return worktreeLane(
    host,
    lane,
    codebase,
    `${run.workflow_name}-${run.id.slice(0, 8)}`,
    platformType,
    userId,
    setupExecutor,
    { ...cut, landing: input.landing },
    remoteIdentity,
    configRoot
  );
}
