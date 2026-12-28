import { observesItemMetadata } from '@archon/workflows/schemas/item-role';
import type { Holds } from '@archon/workflows/schemas/hold';
import type { BindingSource } from '@archon/workflows/schemas/run-metadata';
import { passHolds, skipHeldBinding } from './resource-start-holds';
import {
  awaitingExecution,
  type HeldPreparation,
  type RefusedPreparation,
  type PendingStartBindingInspection,
  type QueuedResourceStartInspection,
  type StartBindingInspection,
} from '@archon/workflows/resource-start-store';
import { isAttentionDegraded } from '@archon/workflows/schemas/attention-degraded';
import { createRunWorktreeSetupExecutor } from './worktree-setup';
import { RUN_AI_CONFIGURATION_METADATA_KEY } from '@archon/workflows/run-ai-configuration';
import {
  prepareRunAiConfiguration,
  assertRunCredentials,
  type PreparedRunAiConfiguration,
  isRunPreflightRefusal,
} from '@archon/workflows/run-preflight';
import { assertRunForgeAccess, runForgeCliContext } from '@archon/workflows/run-forge-access';
import { resolvePrHead } from '@archon/workflows/pr-head-start';
import { assertReadFileSettings } from '@archon/workflows/pack-settings';
import {
  requireTerminalStatusWrite,
  TerminalStatusWriteError,
} from '@archon/workflows/terminal-status-write';
/**
 * The host side of resource starts: prepare accepted receipt bindings, drain queued
 * requests, and start admitted runs through the engine port.
 *
 * It lives in core, not in a CLI or server, because every host drives the same steps
 * and only differs in how it starts an admitted run: the CLI hands each one to a
 * detached process, the server runs it in-process. Admission, the execution claim
 * fence, and recovery stay behind the supplied store; nothing here declares an owner dead.
 */
import { randomUUID } from 'node:crypto';
import { createLogger } from '@archon/paths';
import { canonicalPath } from '@archon/paths/canonical-path';
import type { WorkflowEngineSubmitInput } from '@archon/workflows/engine-port';
import type { RefusedStartFields } from '@archon/workflows/refused-start';
import type { IWorkflowPlatform } from '@archon/workflows/deps';
import {
  finalizeWorkflowSource,
  preparedWorkflowSourceRecord,
  resolveContinuationWorkflow,
  withCapturedSource,
} from '@archon/workflows/run-source';
import { preparedSourceConfigRoot, runProjectConfigRoot } from '@archon/workflows/workflow-source';
import type { JsonValue } from '@archon/workflows/output-ref';
import {
  readWorkflowRunConfigMetadata,
  WORKFLOW_RUN_CONFIG_METADATA_KEY,
} from '@archon/workflows/run-config';
import {
  RESOURCE_START_METADATA_KEY,
  readResourceStartOrigin,
  readResourceStartReceiptId,
  admissionMetadata,
  CHECKOUT_HANDOFF_METADATA_KEY,
  PR_HEAD_METADATA_KEY,
  type CheckoutHandoffRunMetadata,
  type PrHeadRunMetadata,
  type PreparedWorkflowLaunch,
  type ResourceStartBindingIntent,
  type ResourceStartDisposition,
  type ResourceStartRunMetadata,
} from '@archon/workflows/schemas/resource-start';
import type {
  ResolvedWorkflow,
  WorkflowExecutionResult,
  WorkflowLoadResult,
} from '@archon/workflows/schemas/workflow';
import type { WorkflowItem, WorkflowRun } from '@archon/workflows/schemas/workflow-run';
import {
  runInputsMetadata,
  START_EXECUTOR_METADATA_KEY,
  WORKFLOW_SOURCE_METADATA_KEY,
} from '@archon/workflows/schemas/workflow-run';
import { assertWorkflowRequirementsMet } from '@archon/workflows/utils/workflow-requirements';
import { startConfiguration, startLaunchFields } from './start-configuration';
import { unsealWorkflowRunConfig } from '../config/run-config';
import { releaseRunContainer } from '@archon/workflows/container-gate';
import type { Codebase } from '../schemas/codebase';
import type { WorkflowHost } from './host-store';
import { registerRepository } from '../handlers/clone';
import { resolveCodebaseForPath } from '../services/codebase-checkout-resolver';
import { observeStartExecutor } from '../services/run-attention-watch';
import { startRunLiveOwner, type RunLiveOwner } from '../services/run-live-owner';
import { handOffAdmitted, type StartedExecutor } from './start-executor';
import { leaveForInstalledEngine } from './installed-engine-preparation';
import { recordHostDrain } from './host-drain-record';
import { reportRefusedStart } from './refused-drain-start';
import {
  drainFault,
  ResourceStartDrainError,
  type ResourceStartDrainFailure,
} from './resource-start-drain-error';
import { withdrawCommand } from '@archon/workflows/trigger-commands';
import { releaseQueuedLaunchSource } from './queued-launch-source';
import { storedProblem } from '@archon/workflows/schemas/binding-refusal';
import { bindingSource, type StartFiles } from './trigger-files';
import { getTriggersPath, readStartFiles, type RebuiltStart } from './run-ended';
import { rebuildReads, type RebuildReads } from './rebuild-reads';
import { queuedBinding, rebuildStart, startFile, type QueuedBinding } from './waiting-start';
import { createCodebaseChildResolver } from './child-isolation-resolver';
import {
  assertWorktreeStart,
  bindingIsolation,
  executionLane,
  executionLaneOptions,
  type ExecutionLane,
  handoffIsolation,
} from './resource-start-lanes';
import {
  assertItemNotNeeded,
  BindingStartsNothingError,
  resolveBindingInputs,
  selectStartedWorkflow,
} from './binding-workflow';
import { landingLane, withRecordedLanding } from './resource-start-landing';
import {
  bindingItem,
  bindingItemKey,
  captureBindingDefinitions,
  definitionsStartCommit,
} from './binding-definitions';

import {
  forgeRefusalOf,
  preparationRefusal,
  preparationStageFailure,
  type PreparationStage,
} from './preparation-refusal';

const log = createLogger('resource-start-host');

interface BindingIdentity {
  receiptId: string;
  bindingId: string;
  ownerId: string;
}

/** The project `cwd` resolved to, registering its repository when no project owns it yet. */
export async function findOrRegisterCodebase(
  host: Pick<WorkflowHost, 'records'>,
  cwd: string,
  { codebase: found, repoRoot }: Awaited<ReturnType<typeof resolveCodebaseForPath>>
): Promise<Codebase> {
  if (found) return found;
  const registered = repoRoot
    ? await host.records.codebases.getCodebase(
        (await registerRepository(host.records.codebases, repoRoot)).codebaseId
      )
    : null;
  if (!registered) {
    throw new Error(`Cannot prepare a resource start from '${cwd}': register the project first.`);
  }
  return registered;
}

function selectBindingWorkflow(
  launch: ResourceStartBindingIntent['launch'],
  discovered: WorkflowLoadResult
): ResolvedWorkflow {
  const started = selectStartedWorkflow(launch, discovered);
  if ('workflow' in started) return started.workflow;
  throw new BindingStartsNothingError(started.refused);
}

async function assertBindingRequirements(
  host: WorkflowHost,
  intent: ResourceStartBindingIntent,
  workflow: ResolvedWorkflow
): Promise<void> {
  if (!host.deps.isPerUserGitHubEnabled?.() || !workflow.requires?.length) return;
  assertWorkflowRequirementsMet(workflow, {
    githubConnected: Boolean(await host.deps.getUserGithubToken?.(intent.runAsUserId)),
  });
}

function bindingRunMetadata(
  workflow: ResolvedWorkflow,
  sourceRecord: JsonValue,
  origin: ResourceStartRunMetadata,
  inputs: Record<string, JsonValue>,
  preparedAi: PreparedRunAiConfiguration,
  lane: Pick<BindingLane, 'handoff' | 'prHead'>
): Record<string, JsonValue> {
  const { handoff, prHead } = lane;
  return {
    [RUN_AI_CONFIGURATION_METADATA_KEY]: preparedAi.aiConfigurationSnapshot,
    [WORKFLOW_SOURCE_METADATA_KEY]: sourceRecord,
    [RESOURCE_START_METADATA_KEY]: { ...origin },
    ...admissionMetadata(workflow, preparedAi.requirements),
    ...(handoff ? { [CHECKOUT_HANDOFF_METADATA_KEY]: { ...handoff } } : {}),
    ...(prHead ? { [PR_HEAD_METADATA_KEY]: prHead } : {}),
    ...observesItemMetadata(workflow),
    // The authored inputs and those naming the judged repository. The run fixes its
    // settings and defaults on the row at start (resolveRunDispatch); a resume reads that.
    ...(Object.keys(inputs).length > 0 ? runInputsMetadata(inputs) : {}),
    ...(preparedAi.runConfigMetadata
      ? { [WORKFLOW_RUN_CONFIG_METADATA_KEY]: preparedAi.runConfigMetadata }
      : {}),
  };
}

type PreparationResult = ResourceStartDisposition | HeldPreparation | RefusedPreparation;

/** Where a binding's start works, and the checkout it was given when it was given one. */
interface BindingLane {
  isolation: PreparedWorkflowLaunch['execution']['isolation'];
  handoff?: CheckoutHandoffRunMetadata;
  prHead?: PrHeadRunMetadata;
}

/**
 * Freeze one binding's workflow source, inputs and run configuration, then commit it to
 * admission. The capture is kept only when admission keeps a promise to run it: a start
 * a hold turned back is prepared again, from a fresh capture, after the withdrawal.
 */
async function prepareBinding(
  host: WorkflowHost,
  intent: ResourceStartBindingIntent,
  identity: BindingIdentity,
  codebase: Codebase,
  { itemKey, item }: { itemKey: string | undefined; item: WorkflowItem | null },
  { runConfig, models, replay }: Awaited<ReturnType<typeof startConfiguration>>
): Promise<PreparationResult> {
  const cwd = await canonicalPath(intent.launch.cwd);
  return await withCapturedSource(async owner => {
    const captured = await captureBindingDefinitions(host, intent, cwd, codebase, item);
    let { source } = captured;
    owner.hold(source);
    const started = startLaunchFields(intent, source.runId);
    const workflow = selectBindingWorkflow(intent.launch, captured.discovered);
    await assertBindingRequirements(host, intent, workflow);
    const bindingInputs = resolveBindingInputs(intent, workflow);
    if (itemKey === undefined) await assertItemNotNeeded(cwd, workflow, bindingInputs);
    // Before it takes a slot, so the refusal lands on the item's stop. A start on another
    // run's checkout opens its files there, not here, so its run's own start checks them.
    if (!intent.checkoutFrom) await assertReadFileSettings(cwd, workflow, bindingInputs);

    // A pull request's head is read below, once the run's forge credential is known; its
    // lane is refused here, before the read, when it would have no worktree to cut.
    let lane: BindingLane | { prHeadOf: PrHeadRunMetadata['pr'] };
    if (intent.checkoutFrom) {
      const chosen = handoffIsolation(intent.checkoutFrom, workflow, codebase, started.lane);
      lane = {
        isolation: chosen.isolation,
        handoff: { ...intent.checkoutFrom, lane: chosen.lane },
      };
    } else if (intent.checkoutPr) {
      assertWorktreeStart(
        workflow,
        codebase,
        `pull request #${String(intent.checkoutPr.number)}'s head`
      );
      lane = { prHeadOf: intent.checkoutPr };
    } else {
      lane = { isolation: await bindingIsolation(host, intent, workflow, codebase) };
    }

    source = await finalizeWorkflowSource(host.deps, source, { cwd, codebaseId: codebase.id });
    owner.hold(source);
    const { receiptId, bindingId } = identity;
    const origin: ResourceStartRunMetadata = { receiptId, bindingId };
    const preparedAi = await prepareRunAiConfiguration(host.deps, workflow, cwd, {
      configRoot: preparedSourceConfigRoot(source, cwd),
      codebaseId: codebase.id,
      userId: intent.runAsUserId,
      runConfig,
      ...replay,
      ...(models === undefined
        ? {}
        : { modelOverrideLayer: { kind: 'raw' as const, overrides: models } }),
    });
    // Before admission, so a binding its forge cannot serve never takes a slot.
    const site = { cwd, settingsCwd: cwd, codebaseId: codebase.id, supplied: bindingInputs };
    const inputs = await assertRunForgeAccess(host.deps, workflow, preparedAi, site);
    const chosen =
      'prHeadOf' in lane ? await prHeadLane(host, preparedAi, site, lane.prHeadOf) : lane;
    const isolation = withRecordedLanding(chosen.isolation, captured.landing);
    const launch: PreparedWorkflowLaunch = {
      version: 2,
      run: {
        id: source.runId,
        workflow_name: workflow.name,
        origin: { userId: intent.runAsUserId, ...started.origin },
        codebase_id: codebase.id,
        ...started.run,
        metadata: {
          ...bindingRunMetadata(
            workflow,
            preparedWorkflowSourceRecord(source),
            origin,
            inputs,
            preparedAi,
            chosen
          ),
          ...started.metadata,
        },
        ...(isolation.kind === 'worktree' ? {} : { working_path: cwd }),
      },
      execution: { cwd, conversationId: started.conversationId, isolation },
    };

    const disposition = await host.deps.store.completeStartBindingPreparation({
      ...identity,
      launch,
      ...(workflow.resource === undefined ? {} : { resource: workflow.resource }),
    });
    if (!disposition) throw new Error('Preparation ownership changed before durable acceptance.');
    if (disposition.status === 'admitted' || disposition.status === 'queued') owner.adopt();
    // The reason is on the rejected binding, which `trigger inspect` shows; it names no secret.
    if (disposition.status === 'refused')
      log.info({ ...identity, reason: disposition.reason }, 'resource_start.limit_reached');
    return disposition;
  });
}

/**
 * The lane of a start on a pull request's head: a worktree of its own cut at the head the
 * forge reports now, the same lane a read-only stage gets on another run's checkout. A
 * binary that predates `pr_head` cuts the commit too, or fails to find it; it never cuts
 * the base branch instead.
 */
async function prHeadLane(
  host: WorkflowHost,
  preparedAi: PreparedRunAiConfiguration,
  site: { cwd: string; codebaseId: string },
  pr: PrHeadRunMetadata['pr']
): Promise<BindingLane> {
  const prHead = await resolvePrHead(await runForgeCliContext(host.deps, preparedAi, site), pr);
  return { isolation: { kind: 'worktree', fromBranch: prHead.commit }, prHead };
}

async function prepareClaimedBinding(
  host: ResourceStartHost,
  { intent, source }: FollowedStart,
  identity: BindingIdentity
): Promise<PreparationResult> {
  let stage: PreparationStage = 'run_as_user';
  try {
    if (!(await host.records.users.getUserById(intent.runAsUserId))) {
      throw new Error('The configured run-as user no longer exists.');
    }
    stage = 'run_configuration';
    const itemKey = await bindingItemKey(host, intent, identity.receiptId);
    const project = await resolveCodebaseForPath(intent.launch.cwd, host.records.codebases);
    const place = itemKey === undefined ? null : await bindingItem(host, project.codebase, itemKey);
    const configuration = await startConfiguration(host.deps.store, intent, place);
    stage = 'launch_preparation';
    const codebase = await findOrRegisterCodebase(host, intent.launch.cwd, project);
    const on = { itemKey, item: place?.item ?? null };
    return await prepareBinding(host, intent, identity, codebase, on, configuration);
  } catch (error) {
    if (host.engineChanged?.())
      return await leaveForInstalledEngine(
        host.deps.store,
        identity,
        preparationStageFailure(stage),
        error
      );
    // Unknown failures are not an implicit retry policy; the receipt stays inspectable.
    // Configuration and provider errors can contain secret values, so the refusal stores the
    // error's text only with them masked (`preparationRefusal`). The original cause reaches
    // the caller.
    try {
      const binding =
        error instanceof BindingStartsNothingError && source !== undefined
          ? { ...source, reason: error.problem }
          : undefined;
      await host.deps.store.failStartBindingPreparation({
        ...identity,
        error: preparationStageFailure(stage),
        ...preparationRefusal(error, stage),
        ...forgeRefusalOf(error, intent),
        ...(binding === undefined ? {} : { binding }),
      });
    } catch (statusError) {
      throw new AggregateError(
        [error, statusError],
        `Preparation ${preparationStageFailure(stage)}; recording the rejection also failed.`
      );
    }
    throw error;
  }
}

export interface ResourceStartHost extends WorkflowHost {
  /** The configured host identity. A host only prepares and admits work bound to it. */
  hostId: string;
  /** Start one admitted request: the CLI detaches it, the server runs it in-process unawaited. */
  startAdmitted: (requestId: string) => Promise<StartedExecutor | null>;
  /** Told of each start this pass finds refused, once: no later pass prepares it again. */
  startRefused?: (start: RefusedStartFields) => void;
  /**
   * Whether the installed engine changed since this process loaded its code. A failed
   * preparation is then left pending for a current process (`leaveForInstalledEngine`).
   * Omitted by a host that cannot tell, which rejects failures as before.
   */
  engineChanged?: () => boolean;
}

function receiptIdOfLaunch(launch: PreparedWorkflowLaunch | undefined): string | undefined {
  return readResourceStartReceiptId(launch?.run.metadata);
}

/**
 * Prepare every pending binding of this host, or of `receiptIds` only, and start each one
 * admitted now. Each read lists from the oldest binding, one page further than the last,
 * until a read is not cut by its limit; a binding is tried once per call, so one that
 * stays pending (a retryable failure, another process's claim) cannot stall the pass.
 * Failures are collected, not thrown; a failed binding is not retried here.
 */
async function preparePendingBindings(
  host: ResourceStartHost,
  failures: ResourceStartDrainFailure[],
  pass: FollowPass,
  receiptIds?: readonly string[]
): Promise<void> {
  const PAGE = 100;
  const tried = new Set<string>();
  const key = (binding: PendingStartBindingInspection) =>
    'document' in binding ? binding.document : `${binding.receiptId}\n${binding.bindingId}`;
  // Receipt ids go to the store in chunks, so one query never binds more than a page of them.
  const chunks = receiptIds
    ? Array.from({ length: Math.ceil(receiptIds.length / PAGE) }, (_, index) =>
        receiptIds.slice(index * PAGE, (index + 1) * PAGE)
      )
    : [undefined];
  for (const chunk of chunks) {
    for (let limit = PAGE; ; limit += PAGE) {
      const listed = await host.deps.store.listPendingStartBindings({
        hostId: host.hostId,
        receiptIds: chunk,
        limit,
      });
      for (const binding of listed.filter(entry => !tried.has(key(entry)))) {
        tried.add(key(binding));
        await preparePendingBinding(host, failures, pass, binding);
      }
      // The limit counts bindings, not the damaged receipts reported beside them.
      if (listed.filter(entry => !('document' in entry)).length < limit) break;
    }
  }
}

async function preparePendingBinding(
  host: ResourceStartHost,
  failures: ResourceStartDrainFailure[],
  pass: FollowPass,
  binding: PendingStartBindingInspection
): Promise<void> {
  if ('document' in binding) return void failures.push(binding);
  if (!binding.intent) return;
  const { receiptId, bindingId } = binding;
  if (await skipHeldBinding(host, pass.holds, pass.reads.projectKeyOf, receiptId, binding.intent))
    return;
  const identity = { receiptId, bindingId, ownerId: randomUUID() };
  if (!(await host.deps.store.claimStartBindingPreparation(identity))) return;
  let disposition: PreparationResult | undefined;
  try {
    const followed = await followedStart(host, pass, identity, {
      ...binding,
      intent: binding.intent,
    });
    disposition = followed && (await prepareClaimedBinding(host, followed, identity));
  } catch (error) {
    const refused = await reportRefusedStart(host, identity);
    return void failures.push({ receiptId, error, ...(refused ? { refused } : {}) });
  }
  if (disposition?.status === 'admitted')
    await startAdmittedRequest(host, failures, disposition.requestId, receiptId);
  // Refused by its trigger file or at a start limit, which is reported and fails no pass.
  else if (disposition === undefined || disposition.status === 'refused')
    await reportRefusedStart(host, identity);
}

/**
 * One drain pass's trigger directory, read at most once, how a rebuild reads a cause, and the
 * holds read when the pass began.
 */
interface FollowPass {
  files: () => Promise<StartFiles>;
  reads: RebuildReads;
  holds: Holds;
}

function followPass(host: ResourceStartHost, holds: Holds): FollowPass {
  let files: Promise<StartFiles> | undefined;
  return {
    holds,
    files: () => (files ??= readStartFiles(getTriggersPath())),
    reads: rebuildReads(host),
  };
}

/**
 * A claimed start as it prepares: its intent, and the file that made it when that is known,
 * so a refusal of the binding names its own file and never another. That is the registered
 * file `startFile` matches by the receipt's source, host and revision, or the file the
 * receipt's fire stored with it (`firedSource`). No file is looked up by id.
 */
interface FollowedStart {
  intent: ResourceStartBindingIntent;
  source?: BindingSource;
}

/**
 * The start a claimed pending binding prepares: as frozen, or as its changed trigger file
 * builds it now (`startFile`, `rebuildStart`), written to the binding. Undefined when the
 * file refused it, recorded on the binding and as PR 6188's stop on the item. Throws,
 * giving the claim back, when its file is unknown or the rebuild cannot be written.
 */
async function followedStart(
  host: ResourceStartHost,
  pass: FollowPass,
  identity: BindingIdentity,
  binding: StartBindingInspection & { intent: ResourceStartBindingIntent }
): Promise<FollowedStart | undefined> {
  let fate: FollowedStart | RefusedByFile;
  try {
    fate = await followFile(host, pass, identity, binding);
  } catch (error) {
    await host.deps.store.resetStartBindingPreparation(identity);
    throw error;
  }
  return 'refused' in fate ? await refuseByFile(host, identity, fate) : fate;
}

type RefusedByFile = Extract<RebuiltStart, { refused: unknown }>;

/** `followedStart` up to the refusal: the start to prepare, or why its file refuses it. */
async function followFile(
  host: ResourceStartHost,
  pass: FollowPass,
  identity: BindingIdentity,
  binding: StartBindingInspection & { intent: ResourceStartBindingIntent }
): Promise<FollowedStart | RefusedByFile> {
  const { bindingRevision, intent } = binding;
  const receipt = await host.deps.store.getStartReceipt(binding.receiptId);
  const start = receipt ? { receipt, bindingRevision, intent } : undefined;
  const fired = start?.receipt.firedSource ?? undefined;
  const found = start && (await startFile(start, await pass.files(), host.deps.store));
  if (!start || !found) return withSource(binding.intent, fired);
  if ('keep' in found)
    return withSource(binding.intent, found.keep === undefined ? fired : bindingSource(found.keep));
  if ('unknown' in found) throw found.unknown;
  if ('refused' in found) return found;
  const fate = await rebuildStart(found.changed, start, pass.reads);
  if ('refused' in fate) return fate;
  if (!(await host.deps.store.replaceStartBindingIntent({ ...identity, intent: fate.intent })))
    throw new Error('Preparation ownership changed before the rebuilt binding was written.');
  return withSource(fate.intent, bindingSource(found.changed));
}

function withSource(
  intent: ResourceStartBindingIntent,
  source: BindingSource | undefined
): FollowedStart {
  return source === undefined ? { intent } : { intent, source };
}

/**
 * Refuse a start its trigger file can no longer make, on the binding and as PR 6188's stop on
 * the item: what failed (`problem`), and the binding's report when the file is at fault.
 */
async function refuseByFile(
  host: ResourceStartHost,
  identity: BindingIdentity,
  { refused }: RefusedByFile
): Promise<undefined> {
  log.info(
    { ...identity, reason: refused.reason, detail: refused.detail },
    'resource_start.binding_refused_by_file'
  );
  await host.deps.store.failStartBindingPreparation({
    ...identity,
    error: refused.detail,
    problem: storedProblem(refused.detail),
    refusal: refused.reason,
    ...(refused.binding === undefined ? {} : { binding: refused.binding }),
  });
  return undefined;
}

/**
 * Send each queued request whose trigger file was removed or no longer matches its recorded
 * revision (`queuedBinding`) back to preparation before any is admitted: the request leaves its
 * queue and its binding is pending again, in one write. The pass's own preparation then
 * rebuilds, refuses or holds it; this is never the place an intent is replaced or a start
 * refused. A request whose binding does not read goes back too: its file cannot be checked, so
 * it is never admitted, and the pass's preparation reports it. One that cannot go back is
 * reported here, and its resource is added to `failed`, which the pass does not drain. Returns
 * the requests it sent back.
 */
async function returnChangedQueuedStarts(
  host: ResourceStartHost,
  pass: FollowPass,
  queued: readonly QueuedResourceStartInspection[],
  failures: ResourceStartDrainFailure[],
  failed: Set<string>
): Promise<Set<string>> {
  const { store } = host.deps;
  const returned = new Set<string>();
  for (const request of queued) {
    if ('error' in request) continue;
    const origin = readResourceStartOrigin(request.launch.run.metadata);
    if (!origin) continue;
    let binding: QueuedBinding | undefined;
    try {
      binding = await queuedBinding(store, origin, pass.files);
      if (binding === 'kept') continue;
      const launch = await store.returnQueuedStartToPreparation({
        requestId: request.id,
        ...origin,
      });
      if (!launch) continue;
      returned.add(request.id);
      log.info({ requestId: request.id, ...origin }, 'resource_start.queued_start_returned');
      await releaseQueuedLaunchSource(launch);
    } catch (error) {
      failures.push({ receiptId: origin.receiptId, error });
      if (binding === 'damaged' && !returned.has(request.id)) failed.add(request.resource);
    }
  }
  return returned;
}

async function startAdmittedRequest(
  host: ResourceStartHost,
  failures: ResourceStartDrainFailure[],
  requestId: string,
  receiptId: string | undefined
): Promise<void> {
  try {
    await handOffAdmitted(host, requestId);
  } catch (error) {
    failures.push({ receiptId, error });
  }
}

/**
 * Prepare every binding of `receiptIds` on this host and start those admitted now, leaving
 * the host's other work to its own drain: what an ending process does for the starts it caused.
 */
export async function startReceiptBindings(
  host: ResourceStartHost,
  receiptIds: ReadonlySet<string>
): Promise<void> {
  const holds = await passHolds(host);
  if (holds === null) return;
  const failures: ResourceStartDrainFailure[] = [];
  await preparePendingBindings(host, failures, followPass(host, holds), [...receiptIds]);
  if (failures.length > 0) throw new ResourceStartDrainError(failures);
}

/**
 * Re-dispatch pending admitted starts on this host that this process proves `unowned`
 * (`hand_off_failed`, or a recorded local process that is gone). Unknown starts are never
 * touched. Clearing the stale `start_executor` record before handing off ensures that an
 * uncertain or interrupted re-dispatch leaves the run `unknown` rather than looping.
 */
async function redispatchUnownedStarts(
  host: ResourceStartHost,
  failures: ResourceStartDrainFailure[]
): Promise<void> {
  const { store } = host.deps;
  const unfinished = await store.listUnfinishedRuns();
  for (const entry of unfinished) {
    if (isAttentionDegraded(entry)) continue;
    if (entry.status !== 'pending' || entry.parent_run_id !== null) continue;
    const request = await store.getResourceStartRequest(entry.id);
    if (request?.status !== 'admitted' || request.hostId !== host.hostId) continue;
    const waiting = await awaitingExecution(request, entry, {
      observe: pending => observeStartExecutor(store, pending),
    });
    if (waiting?.state !== 'unowned') continue;
    // Clear the stale absence proof while still pending; false means an executor claimed it.
    const cleared = await store.updateWorkflowRunMetadataIfPending(request.id, {
      [START_EXECUTOR_METADATA_KEY]: null,
    });
    if (!cleared) continue;
    const receiptId = readResourceStartReceiptId(entry.metadata);
    log.info(
      { requestId: request.id, hostId: host.hostId, ...(receiptId ? { receiptId } : {}) },
      'resource_start.unowned_redispatched'
    );
    await startAdmittedRequest(host, failures, request.id, receiptId);
  }
}

/**
 * One host pass: re-dispatch this host's provably `unowned` admitted starts, admit its queued
 * requests while their slots have capacity, then prepare all its pending receipt bindings,
 * handing each admitted start to the host.
 * Queued requests go before pending bindings because a new start yields to an older runnable
 * request of its host (`decideStart`): after a hold, a held `overlap: skip` binding
 * would otherwise be dropped behind requests the hold left undrained. A damaged receipt is
 * reported after the pass. Safe to run concurrently with other hosts and processes: the
 * store claims preparation and admission atomically.
 *
 * Every drain of a host runs here, so here its outcome is recorded (`recordHostDrain`) for
 * attention: a failed pass is listed while starts wait on the host, and the next pass that
 * does not fail clears it, one the install hold keeps included: the hold then explains the
 * wait. A start the pass refused still fails it for its caller, but is not recorded: no later
 * drain clears it (`drainFault`). A pass that failed throws its own error; one with nothing to
 * record as failed throws a record it could not write, so its caller reports that.
 */
export async function drainResourceStartHost(host: ResourceStartHost): Promise<void> {
  let failure: { error: unknown } | null = null;
  let fault: { error: unknown } | null = null;
  try {
    const holds = await passHolds(host);
    if (holds !== null) await drainHostPass(host, holds);
  } catch (error) {
    failure = { error };
    const remaining = drainFault(error);
    if (remaining !== undefined) fault = { error: remaining };
  }
  try {
    await recordHostDrain(host.deps.store, host.hostId, fault);
  } catch (error) {
    log.error({ err: error as Error, hostId: host.hostId }, 'resource_start.drain_record_failed');
    if (fault === null) throw error;
  }
  if (failure !== null) throw failure.error;
}

async function drainHostPass(host: ResourceStartHost, holds: Holds): Promise<void> {
  const failures: ResourceStartDrainFailure[] = [];
  const start = (requestId: string, receiptId?: string): Promise<void> =>
    startAdmittedRequest(host, failures, requestId, receiptId);

  await redispatchUnownedStarts(host, failures);

  const pass = followPass(host, holds);
  const listed = await host.deps.store.listQueuedResourceStartsForHost(host.hostId);
  const failed = new Set<string>();
  const returned = await returnChangedQueuedStarts(host, pass, listed, failures, failed);
  const queued = listed.filter(request => !returned.has(request.id));
  const drain = async (resource: string): Promise<boolean> => {
    let decisions: Awaited<ReturnType<typeof host.deps.store.drainResourceStarts>>;
    try {
      decisions = await host.deps.store.drainResourceStarts({ hostId: host.hostId, resource });
    } catch (error) {
      const receiptIds = new Set(
        queued
          .filter(request => request.resource === resource)
          .map(request =>
            'error' in request ? request.receiptId : receiptIdOfLaunch(request.launch)
          )
      );
      const failure = new Error(
        `Resource '${resource}' drain failed: ${error instanceof Error ? error.message : String(error)}`,
        { cause: error }
      );
      for (const receiptId of receiptIds) failures.push({ receiptId, error: failure });
      failed.add(resource);
      return false;
    }
    for (const decision of decisions) {
      if (decision.status === 'returned') {
        log.info({ requestId: decision.requestId }, 'resource_start.queued_start_returned');
        // Reported, not thrown: the drain already admitted the decisions after this one, and
        // nothing else would start them.
        await releaseQueuedLaunchSource(decision.launch).catch((error: unknown) => {
          failures.push({ receiptId: receiptIdOfLaunch(decision.launch), error });
        });
      }
      if (decision.status === 'admitted') {
        // A queued request names its receipt in the run metadata written at preparation.
        const request = queued.find(item => item.id === decision.requestId);
        const launch = request && !('error' in request) ? request.launch : undefined;
        await start(decision.requestId, receiptIdOfLaunch(launch));
      }
    }
    // A returned start leaves its slot to the next one in the queue.
    return decisions.length > 0;
  };
  // Under the run limit a resource's drain stops at the host's next start its decision admits
  // on another resource (`drainAdmits`), so the pass repeats while it admits anything.
  const resources = queuedDrainResources(queued, failures);
  for (let admitted = true; admitted; ) {
    admitted = false;
    for (const resource of resources)
      if (!failed.has(resource) && (await drain(resource))) admitted = true;
  }

  await preparePendingBindings(host, failures, pass);

  if (failures.length > 0) {
    throw new ResourceStartDrainError(failures);
  }
}

function queuedDrainResources(
  queued: readonly QueuedResourceStartInspection[],
  failures: ResourceStartDrainFailure[]
): string[] {
  for (const request of queued) {
    if (!('error' in request)) continue;
    failures.push({
      receiptId: request.receiptId,
      // It fails every drain of its host until it leaves the queue, so the text names how.
      error: new Error(
        `Queued request '${request.id}' is invalid; withdraw it: ${withdrawCommand(request.id)}`,
        { cause: request.error }
      ),
    });
  }
  return [...new Set(queued.flatMap(request => ('error' in request ? [] : [request.resource])))];
}

export interface StartAdmittedResourceStartInput {
  requestId: string;
  hostId: string;
  host: WorkflowHost;
  /**
   * Where the pending run executes: its platform, conversation id (`fallbackConversationId`,
   * a bare correlation id, when the host has none) and the run as delivery left it. A throw
   * fails the still-pending run as `launch_failed`.
   */
  createDelivery: (
    run: WorkflowRun,
    fallbackConversationId: string
  ) => Promise<{ platform: IWorkflowPlatform; conversationId: string; run: WorkflowRun }>;
  /**
   * Called once this process holds the run's exact live-owner lock, before the engine
   * claims the run. Returns the release called after the run settles. The CLI settles
   * the owned run on a graceful signal here; the server omits it because one process
   * hosts many runs and must not install process-wide handlers per run.
   */
  guardOwnedRun?: (owned: {
    runId: string;
    liveOwner: RunLiveOwner;
    getExecutionClaim: () => string | null | undefined;
  }) => () => void;
  /**
   * The PID of a detached process that executes only this run and leads its own process
   * group. Registering it lets `archon workflow cancel` terminate that tree. The server
   * omits it: its process hosts many runs and must never be the target of a stop.
   */
  detachedProcessPid?: number;
}

/**
 * Start one admitted pending run through the engine port. It is read again under its owner
 * lock, which cancel holds for a pending run; the engine's pending claim fences execution.
 *
 * Owned preparation errors fail only a still-pending run. Submission belongs to the
 * engine: a rejection there does not establish that execution never started.
 */
export async function startAdmittedResourceStart(
  input: StartAdmittedResourceStartInput
): Promise<WorkflowExecutionResult> {
  const { host } = input;
  const runId = (await loadAdmittedResourceStart(input)).run.id;
  const liveOwner = await startRunLiveOwner(runId, {
    detachedProcessPid: input.detachedProcessPid,
  });
  let ownedExecutionClaim: string | null | undefined;
  let releaseGuard: (() => void) | undefined;
  try {
    const { launch, run } = await loadAdmittedResourceStart(input);
    releaseGuard = input.guardOwnedRun?.({
      runId: run.id,
      liveOwner,
      getExecutionClaim: () => ownedExecutionClaim,
    });
    let submission: WorkflowEngineSubmitInput;
    // Torn down here only if preparation fails; once submitted, the engine owns teardown.
    let container: ExecutionLane['container'];
    try {
      submission = await prepareAdmittedResourceSubmission(
        input,
        { launch, run },
        claim => {
          ownedExecutionClaim = claim;
        },
        created => {
          container = created;
        }
      );
    } catch (error) {
      if (container) await releaseRunContainer(host.deps, run.id, container, 'ending');
      if (error instanceof TerminalStatusWriteError || liveOwner.isStopRequested()) throw error;
      const message = error instanceof Error ? error.message : String(error);
      const preflightRefusal = isRunPreflightRefusal(error);
      const failure = { pendingOnly: true, exitReason: 'launch_failed', preflightRefusal } as const;
      const { failed } = await requireTerminalStatusWrite(
        host.deps.store.failWorkflowRun(run.id, message, failure),
        { workflowRunId: run.id, site: 'resource_start.launch_failed', failure: error }
      );
      if (failed && preflightRefusal)
        return { success: false, workflowRunId: run.id, error: message };
      throw error;
    }
    return await host.engine.submit(submission);
  } finally {
    releaseGuard?.();
    await liveOwner.close().catch((error: unknown) => {
      log.error({ err: error as Error, runId }, 'resource_start.live_owner_close_failed');
    });
  }
}

async function prepareAdmittedResourceSubmission(
  input: StartAdmittedResourceStartInput,
  { launch, run: admitted }: Awaited<ReturnType<typeof loadAdmittedResourceStart>>,
  onExecutionClaimed: (claim: string | null) => void,
  onContainer: (container: NonNullable<ExecutionLane['container']>) => void
): Promise<WorkflowEngineSubmitInput> {
  const { host } = input;
  const frozen = await resolveContinuationWorkflow(host.deps, admitted, launch.execution.cwd);
  if (!frozen) throw new Error(`Admitted run '${admitted.id}' has no frozen workflow source.`);
  const codebase = await host.records.codebases.getCodebase(launch.run.codebase_id);
  if (!codebase) throw new Error(`Admitted run '${admitted.id}' names a missing project.`);
  const delivered = await input.createDelivery(admitted, launch.execution.conversationId);
  const { platform, run, conversationId } = delivered;
  const sealed = readWorkflowRunConfigMetadata(run.metadata);
  const runConfig = sealed
    ? { runConfig: { layer: unsealWorkflowRunConfig(sealed), source: sealed.source } }
    : {};
  const preparedAiConfiguration = await prepareRunAiConfiguration(
    host.deps,
    frozen.workflow,
    launch.execution.cwd,
    {
      configRoot: runProjectConfigRoot(run.metadata, launch.execution.cwd),
      aiConfigurationRun: run,
      inheritAiConfiguration: true,
      userId: run.user_id ?? undefined,
      codebaseId: codebase.id,
      ...runConfig,
    }
  );
  await assertRunCredentials(host.deps, preparedAiConfiguration, { cwd: launch.execution.cwd });
  const base = await landingLane(host, codebase, run, launch.execution.isolation);
  const execution = await executionLane(host, {
    run,
    ...base,
    startCommit: await definitionsStartCommit(run, codebase, base.baseOverride, base.remoteEnv),
    codebase,
    cwd: launch.execution.cwd,
    platformType: platform.getPlatformType(),
    setupExecutor: createRunWorktreeSetupExecutor(host.deps, run, preparedAiConfiguration.config),
  });
  if (execution.container) onContainer(execution.container);
  // The conversation a start named keeps its worktree (`isConversationCheckout`); a web worker does not.
  if (run.conversation_id && run.parent_conversation_id === null && execution.envId)
    await host.records.conversations.bindConversationCheckout(run.conversation_id, codebase.id, {
      cwd: execution.cwd,
      isolation_env_id: execution.envId,
    });

  const baseBranch = codebase.default_branch?.trim() || undefined;
  return {
    platform,
    conversationId,
    cwd: execution.cwd,
    workflow: frozen.workflow,
    userMessage: run.user_message ?? '',
    origin: run.origin ?? undefined,
    options: {
      preCreatedRun: run,
      onExecutionClaimed,
      preparedAiConfiguration,
      codebaseId: codebase.id,
      baseBranch,
      ...executionLaneOptions(execution, frozen.workflow),
      // A hand-off lane too: it keeps the handed-on checkout and proposes against the base.
      ...(base.baseOverride ? { baseOverride: base.baseOverride } : {}),
      resolveChildIsolation: createCodebaseChildResolver(
        host.records.isolation,
        codebase,
        {
          baseBranch,
          createdByPlatform: platform.getPlatformType(),
          createdByUserId: run.user_id ?? undefined,
        },
        host.deps
      ),
      // A fresh claim reseals caller configuration, so restore the one sealed at intake.
      ...runConfig,
    },
  };
}

async function loadAdmittedResourceStart(input: StartAdmittedResourceStartInput) {
  const { host } = input;
  const request = await host.deps.store.getResourceStartRequest(input.requestId);
  if (request?.status !== 'admitted' || request.hostId !== input.hostId) {
    throw new Error('Execution requires an admitted request for this configured host.');
  }
  const { launch } = request;
  const run = await host.deps.store.getWorkflowRun(launch.run.id);
  if (run?.status !== 'pending') {
    throw new Error(`Admitted run '${launch.run.id}' is ${run?.status ?? 'missing'}, not pending.`);
  }
  return { launch, run };
}
