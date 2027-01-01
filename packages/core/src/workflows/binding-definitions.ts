/**
 * Where a binding start reads its definitions, and the commit its worktree is cut from.
 * See `withLayeredDefinitions` for the rule.
 */
import { toBranchName, type BranchName } from '@archon/git';
import { projectKeyForCodebase } from '@archon/paths/archon-paths';
import { CLI_WORKFLOW_SURFACE, spellRunCommand } from '@archon/workflows/deps';
import { RunPreflightRefusedError } from '@archon/workflows/run-preflight-refusal';
import {
  disposeWorkflowSource,
  prepareWorkflowSource,
  type PreparedWorkflowSource,
} from '@archon/workflows/run-source';
import { baseRefName } from '@archon/workflows/workflow-source';
import type { ResourceStartBindingIntent } from '@archon/workflows/schemas/resource-start';
import type { RunRecord } from '@archon/workflows/schemas/restart-from';
import type { WorkflowLoadResult } from '@archon/workflows/schemas/workflow';
import { readWorkflowSourceState, type WorkflowItem } from '@archon/workflows/schemas/workflow-run';
import type { Codebase } from '../schemas/codebase';
import {
  bindingDefinitionsPlan,
  readBindingDefinitions,
  resolveDefinitionsBase,
  withBasePackSettings,
  withLayeredDefinitions,
} from './definition-source';
import type { WorkflowHost } from './host-store';
import { LandingBranchRefusedError } from './item-landing';
import { prepareLaunchBase } from './launch-base';
import { type RemoteReadIdentity, remoteReadIdentity } from './remote-read';
import { operatorBase } from './resource-start-landing';
import { restartRefusalOf } from './run-restart';
import type { StartItemPlace } from './start-configuration';

/**
 * Capture a binding's definitions by the rule in `bindingDefinitionsPlan`, with the item's
 * landing branch when it could be read; the launch records that branch (`landingLane`). An
 * operator's explicit base outranks the landing branch (`operatorBase`), so it is not read.
 * `startId` is the id the start was recorded with, which its run gets.
 */
export async function captureBindingDefinitions(
  host: WorkflowHost,
  intent: ResourceStartBindingIntent,
  cwd: string,
  codebase: Codebase,
  item: WorkflowItem | null,
  startId: string | null
): Promise<CapturedRead & { landing: string | undefined }> {
  // The remote is read as the binding's run-as user, not as the process that fires it: a
  // node whose own run is scrubbed can start work for a connected user, and an unconnected
  // run-as user gets the scrub, so nothing reaches the host login. Resolved only when a
  // remote is read: a checkout read as it is needs no credential.
  let runAs: Promise<RemoteReadIdentity> | undefined;
  const runAsIdentity = () =>
    (runAs ??= remoteReadIdentity(host.deps, codebase, intent.runAsUserId));
  const landing =
    item && !operatorBase(intent.bindingId, intent.launch.isolation)
      ? await preparedLanding(host, codebase, item, runAsIdentity)
      : undefined;
  const read = readCapture(host, cwd, startId);
  return { ...(await captureSource(read, intent, cwd, codebase, landing, runAsIdentity)), landing };
}

/** A capture, with the workflows discovered in it. */
interface CapturedRead {
  source: PreparedWorkflowSource;
  discovered: WorkflowLoadResult;
}

type ReadCapture = (
  options: Omit<Parameters<typeof prepareWorkflowSource>[1], 'runId'>
) => Promise<CapturedRead>;

/** Capture a source for the start `startId` and discover the workflows in it. */
function readCapture(host: WorkflowHost, cwd: string, startId: string | null): ReadCapture {
  return async options => {
    const source = await prepareWorkflowSource(host.deps, {
      ...options,
      ...(startId === null ? {} : { runId: startId }),
    });
    try {
      const { discoverWorkflowsWithConfig } = await import('@archon/workflows/workflow-discovery');
      return {
        source,
        discovered: await discoverWorkflowsWithConfig(cwd, host.deps.loadConfig, source.roots),
      };
    } catch (error) {
      await disposeWorkflowSource({ captureRoot: source.anchor.root });
      throw error;
    }
  };
}

async function captureSource(
  read: ReadCapture,
  intent: ResourceStartBindingIntent,
  cwd: string,
  codebase: Codebase,
  landing: string | undefined,
  runAsIdentity: () => Promise<RemoteReadIdentity>
): Promise<CapturedRead> {
  const plan = bindingDefinitionsPlan(intent.launch, cwd, codebase, landing);
  const dispose = ({ source }: CapturedRead): Promise<void> =>
    disposeWorkflowSource({ captureRoot: source.anchor.root });
  if (plan.kind === 'directory') {
    const options = { sourceRoot: plan.root, definitions: plan.definitions };
    if (plan.settings === undefined) return read(options);
    const settings = { ...plan.settings, remoteIdentity: runAsIdentity };
    await runAsIdentity();
    return readBindingDefinitions(
      intent.launch,
      () => withBasePackSettings(settings, packSettings => read({ ...options, packSettings })),
      () => read(options),
      dispose
    );
  }
  // Resolved before the read, here and above: an identity the fire cannot get fails it, with
  // no fallback.
  await runAsIdentity();
  const input = { ...plan.input, remoteIdentity: runAsIdentity };
  return readBindingDefinitions(
    intent.launch,
    () =>
      withLayeredDefinitions(input, composed =>
        read({
          sourceRoot: composed.root,
          origin: cwd,
          includeProjectConfig: true,
          definitions: composed.definitions,
          packSettings: composed.packSettings,
        })
      ),
    () => read({ sourceRoot: cwd, definitions: { from: 'checkout', checkout: cwd } }),
    dispose
  );
}

/**
 * The item's landing branch, for the base its definitions are read from and for the launch
 * to record. A branch that cannot be used is refused when the run starts (`landingLane`),
 * on the run with its reason, so here it only leaves the base to the binding. The lane is
 * not chosen yet, so the in-place refusal is left to the start too.
 */
async function preparedLanding(
  host: WorkflowHost,
  codebase: Codebase,
  item: WorkflowItem,
  remoteIdentity: () => Promise<RemoteReadIdentity>
): Promise<string | undefined> {
  try {
    const launch = { item, inPlace: false, remoteIdentity };
    return (await prepareLaunchBase(host.deps.store, codebase, launch))?.branch;
  } catch (error) {
    if (error instanceof LandingBranchRefusedError) return undefined;
    throw error;
  }
}

/**
 * The key of the item a binding start is on: the binding's, else the receipt's. Undefined for
 * a start on no item.
 */
export async function bindingItemKey(
  host: WorkflowHost,
  intent: ResourceStartBindingIntent,
  receiptId: string
): Promise<string | undefined> {
  return intent.itemKey ?? (await host.deps.store.getStartReceipt(receiptId))?.itemKey ?? undefined;
}

/**
 * The item `itemKey` names: the one admission's `namedItem` writes the run onto, in
 * `codebase`, the registered project of the launch cwd. `item` is null while the item is
 * not written yet. Null in a project not registered yet.
 */
export async function bindingItem(
  host: WorkflowHost,
  codebase: Codebase | null,
  itemKey: string
): Promise<StartItemPlace | null> {
  // No registered project means no item yet: admission registers it and writes the item new.
  if (!codebase) return null;
  const projectKey = projectKeyForCodebase(codebase, codebase.default_cwd);
  const found = await host.deps.store.getItemRuns(projectKey, itemKey);
  return { projectKey, key: itemKey, item: found?.item ?? null };
}

/** The base a start would run on is another branch than its definitions were read from. */
export class BaseChangedRefusedError extends RunPreflightRefusedError {
  constructor(message: string) {
    super(message);
    this.name = 'BaseChangedRefusedError';
  }
}

/**
 * The commit a run's worktree is cut from when its definitions came from the base branch:
 * the one they were captured at, so code and definitions are one commit. A start that
 * waited in the queue runs on a base as old as its wait. Refused when the base the run
 * now takes is another branch than its definitions came from, since the run would then
 * propose against one branch with the definitions of another. The refusal names the restart,
 * which reads the definitions again from the base the start takes then (`restartBase`).
 * The base compared is resolved as worktree creation resolves it, so an item that lost its landing
 * branch while it waited (an inherited `part_of` link ended) is compared with the project
 * default, not waved on. With no base named, that reads the remote's default branch, as the
 * run's user (`remoteIdentity`).
 */
export async function definitionsStartCommit(
  run: RunRecord,
  codebase: Pick<Codebase, 'default_cwd' | 'default_branch'>,
  {
    baseOverride,
    remoteIdentity,
  }: { baseOverride?: string; remoteIdentity: () => Promise<RemoteReadIdentity> }
): Promise<{ commit: string; branch: BranchName } | undefined> {
  const state = readWorkflowSourceState(run.metadata);
  const definitions = state.kind === 'recorded' ? state.record.definitions : undefined;
  if (definitions?.from !== 'base') return undefined;
  const { branch } = await resolveDefinitionsBase({
    checkout: codebase.default_cwd,
    baseOverride,
    defaultBranch: codebase.default_branch?.trim() || undefined,
    remoteIdentity,
  });
  if (branch !== definitions.branch)
    // A resource start, the only run this reads, is top-level, so it has no parent to read.
    throw new BaseChangedRefusedError(
      `Run '${run.id}' read its definitions from ${baseRefName(definitions)}, ` +
        `but its base is now '${branch}', so it was not started. ` +
        (restartRefusalOf(run, undefined)?.message ??
          `Start it again on its current base: ${spellRunCommand(CLI_WORKFLOW_SURFACE, 'restart', run.id)}`)
    );
  return { commit: definitions.commit, branch: toBranchName(definitions.branch) };
}
