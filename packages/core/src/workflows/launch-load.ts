/**
 * What an admitted start's launch loads before it creates anything: the workflow it froze and the
 * AI configuration recorded with it. The launch reads them here (`startAdmittedResourceStart`),
 * and a drain on a replaced engine asks here first (`launchableHere`), so a start this process
 * would fail to load is never admitted by it.
 */
import { tellOperator } from '@archon/paths/operator-warning';
import { createLogger } from '@archon/paths';
import { engineChangedSinceLoad } from '@archon/paths/engine-fingerprint';
import type { QueuedResourceStartInspection } from '@archon/workflows/resource-start-store';
import { readWorkflowRunConfigMetadata } from '@archon/workflows/run-config';
import { prepareRunAiConfiguration } from '@archon/workflows/run-preflight';
import { resolveContinuationWorkflow } from '@archon/workflows/run-source';
import type { PreparedWorkflowLaunch } from '@archon/workflows/schemas/resource-start';
import type { ResolvedWorkflow } from '@archon/workflows/schemas/workflow';
import { readWorkflowSourceState, type WorkflowRun } from '@archon/workflows/schemas/workflow-run';
import { runProjectConfigRoot } from '@archon/workflows/workflow-source';
import { unsealWorkflowRunConfig } from '../config/run-config';
import type { WorkflowHost } from './host-store';

const log = createLogger('launch-load');

/** The workflow an admitted run froze, as this process reads it. */
export async function frozenWorkflow(
  host: Pick<WorkflowHost, 'deps'>,
  run: Parameters<typeof resolveContinuationWorkflow>[1],
  cwd: string
) {
  const frozen = await resolveContinuationWorkflow(host.deps, run, cwd);
  if (!frozen) throw new Error(`Admitted run '${run.id}' has no frozen workflow source.`);
  return frozen;
}

/** The AI configuration recorded with a run, and the caller's run config sealed at its intake. */
export async function frozenAiConfiguration(
  host: Pick<WorkflowHost, 'deps'>,
  workflow: ResolvedWorkflow,
  run: Pick<WorkflowRun, 'metadata'> & { userId: string | undefined; codebaseId: string },
  cwd: string
) {
  const sealed = readWorkflowRunConfigMetadata(run.metadata);
  const runConfig = sealed
    ? { runConfig: { layer: unsealWorkflowRunConfig(sealed), source: sealed.source } }
    : {};
  const preparedAi = await prepareRunAiConfiguration(host.deps, workflow, cwd, {
    configRoot: runProjectConfigRoot(run.metadata, cwd),
    aiConfigurationRun: run,
    inheritAiConfiguration: true,
    userId: run.userId,
    codebaseId: run.codebaseId,
    ...runConfig,
  });
  return { runConfig, preparedAi };
}

/**
 * Whether this process loads each queued launch it checked, by request and captured source. Neither
 * the capture nor the code this process runs changes, so each is loaded once and not on every pass.
 */
const loads = new Map<string, boolean>();

async function loadsHere(
  host: Pick<WorkflowHost, 'deps'>,
  { run, execution: { cwd } }: PreparedWorkflowLaunch
): Promise<boolean> {
  const source = readWorkflowSourceState(run.metadata);
  const key = `${run.id}\n${source.kind === 'recorded' ? source.record.digest : source.kind}`;
  const known = loads.get(key);
  if (known !== undefined) return known;
  let loaded = true;
  try {
    const { workflow } = await frozenWorkflow(host, { ...run, files_retired_at: null }, cwd);
    const owner = { userId: run.origin?.userId ?? undefined, codebaseId: run.codebase_id };
    await frozenAiConfiguration(host, workflow, { metadata: run.metadata, ...owner }, cwd);
  } catch (error) {
    loaded = false;
    log.warn({ err: error as Error, requestId: run.id }, 'resource_start.queued_launch_not_loaded');
    tellOperator(`Queued start ${run.id} cannot load its workflow: ${(error as Error).message}`);
  }
  loads.set(key, loaded);
  return loaded;
}

/**
 * The queued requests a drain here may admit, or undefined for all of them while the installed
 * engine is the one this process loaded. A process on a newer engine may have prepared a start
 * this code cannot load; admitted here, its run would fail for good. Left out, it stays queued
 * while its resource is full, and then goes back to preparation (`returnUnloadedStarts`). Naming the requests that load,
 * not those that do not, also leaves out one queued since `queued` was read.
 */
export async function launchableHere(
  host: Pick<WorkflowHost, 'deps'>,
  queued: readonly QueuedResourceStartInspection[]
): Promise<ReadonlySet<string> | undefined> {
  if (!engineChangedSinceLoad()) return undefined;
  const launchable = new Set<string>();
  for (const request of queued)
    if (!('error' in request) && (await loadsHere(host, request.launch)))
      launchable.add(request.id);
  return launchable;
}
