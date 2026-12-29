import { OwnedRunLease } from '../utils/owned-run-lease';
import type { WorkflowHost } from '@archon/core/workflows/host-store';
import {
  claimDetachedRunProcessOwner,
  DETACHED_RUN_OWNER_ENV,
} from '../utils/detached-run-control';
import { getLog, type WorkflowRunOptions } from './workflow-shared';
import type { ResumeRefusal } from '@archon/core/operations/workflow-operations';
import { runDryRun } from './workflow-dry-run';
import {
  type PendingWaitContinuation,
  type WaitResumeAttempt,
  awaitDurableWaitDeadline,
  buildWaitResumeAttempt,
  supersedingRefusal,
} from './workflow-wait-continuation';
import {
  admitRunExecution,
  selectRunWorkflow,
  type OwnedRunRequest,
} from './workflow-run-admission';
import {
  prepareForegroundLaunch,
  provisionWorkspace,
  recordConversationLaunch,
} from './workflow-run-launch';
import { executeOwnedRun } from './workflow-run-execution';
import { dryRunDefinitions, pinnedInPlace } from './workflow-run-definitions';
import { worktreeSettingFiles } from '@archon/core/workflows/run-pack-settings';
import { frozenPackSettingsSource } from '@archon/workflows/workflow-source';
import {
  DefinitionSourceError,
  withLayeredDefinitions,
  type ComposedDefinitions,
} from '@archon/core/workflows/definition-source';
import type { PlainExit } from '../utils/exit-codes';

/**
 * `workflow dry-run <name>`: trace the workflow through the simulator, on a host of its own. It
 * writes no run and contacts no provider.
 */
export async function workflowDryRunCommand(
  cwd: string,
  workflowName: string,
  userMessage: string,
  options: WorkflowRunOptions
): Promise<PlainExit> {
  const { createCliWorkflowHost } = await import('../utils/workflow-host');
  const host = await createCliWorkflowHost();
  return await previewRun({
    host,
    cwd,
    workflowName,
    userMessage,
    options,
    detachedProcessOwner: false,
  });
}

/**
 * A dry run reads the definitions, pack settings included, that a worktree run of the checkout
 * would: the base branch with the checkout's uncommitted changes on top, composed for the
 * length of the dry run, unless the checkout is a folder project or in no repository, or its
 * workflow pins itself in place.
 */
async function previewRun(request: OwnedRunRequest): Promise<PlainExit> {
  const { host, cwd, userMessage, options, workflowName } = request;
  const previewInPlace = async (): Promise<PlainExit> => {
    const { workflow } = await selectRunWorkflow({ ...request, previewRoot: undefined });
    return await runDryRun(host, workflow, cwd, userMessage, options);
  };
  const previewComposed = async (
    composed: ComposedDefinitions
  ): Promise<PlainExit | 'in-place'> => {
    const { workflow } = await selectRunWorkflow({ ...request, previewRoot: composed.root });
    if (workflow.worktree?.enabled === false) return 'in-place';
    return await runDryRun(host, workflow, cwd, userMessage, options, {
      root: composed.root,
      packSettings: frozenPackSettingsSource(composed.packSettings),
      settingFiles: worktreeSettingFiles(cwd, composed.packSettings.record),
    });
  };
  const layered = await dryRunDefinitions(host, cwd);
  if (layered === undefined) return await previewInPlace();
  let outcome: PlainExit | 'in-place';
  try {
    outcome = await withLayeredDefinitions(layered, previewComposed);
  } catch (error) {
    if (
      !(error instanceof DefinitionSourceError) ||
      !(await pinnedInPlace(host, cwd, workflowName))
    )
      throw error;
    outcome = 'in-place';
  }
  return outcome === 'in-place' ? await previewInPlace() : outcome;
}

/**
 * One attempt of a resumed run: select the workflow from the source the run froze, admit it,
 * then provision and execute it here. A container run's container is restarted only once
 * the engine admits the resume (`executeOwnedRun`).
 */
async function runResumeAttempt(
  request: OwnedRunRequest
): Promise<PendingWaitContinuation | undefined> {
  const selection = await selectRunWorkflow(request);
  const admission = await admitRunExecution(request, selection);
  const launch = await prepareForegroundLaunch(request, admission);
  const lease = new OwnedRunLease(request.detachedProcessOwner);
  try {
    if (!launch.resumesInContainer) {
      await provisionWorkspace(launch);
      await recordConversationLaunch(launch);
    }
    return await executeOwnedRun(launch, lease);
  } finally {
    await lease.close();
  }
}

/**
 * Execute a resumed run in this process: the resume executor `continueResumedRun` calls it
 * with the run `runResume` admitted, and it re-executes that run's frozen graph, skipping its
 * completed nodes.
 *
 * When the attempt pauses on a time, event or usage-limit wait, this command owns
 * waking the run: it sleeps until the wait is due (`awaitDurableWaitDeadline`) and
 * re-executes through the same continuation path `archon workflow resume` uses. That is what makes a
 * CLI-only install able to finish a wait without `archon serve`. The pause itself is
 * unchanged — the row stays `paused` and the live owner is released between segments
 * — so another host can still take the run and this loop then stops, whether it notices
 * the moved row at its poll or when its own claim on the wait loses.
 */
export async function executeResumedRun(
  host: WorkflowHost,
  cwd: string,
  workflowName: string,
  userMessage: string,
  options: WorkflowRunOptions,
  /** Told the run's id once the engine admits the resume (`continueResumedRun`). */
  notifyResumeAccepted?: (runId: string) => void
): Promise<void> {
  // Read the marker once, before any provider or bash subprocess can inherit it: every
  // attempt in this process is the detached owner, and a resumed segment must keep its
  // active-stop lease (`archon workflow cancel`) and detached failure exit code.
  const detachedProcessOwner = process.env[DETACHED_RUN_OWNER_ENV] === '1';
  if (detachedProcessOwner) Reflect.deleteProperty(process.env, DETACHED_RUN_OWNER_ENV);

  const processClaim = detachedProcessOwner ? claimDetachedRunProcessOwner() : undefined;
  let attempt: WaitResumeAttempt = { cwd, workflowName, userMessage, options };
  // The run whose wait this loop is continuing; undefined on the first attempt.
  let resumingOwnWait: string | undefined;
  for (;;) {
    let pending: PendingWaitContinuation | undefined;
    try {
      await processClaim;
      pending = await runResumeAttempt({
        host,
        ...attempt,
        detachedProcessOwner,
        notifyResumeAccepted,
      });
    } catch (error) {
      // Only the loop's own continuation can lose its run quietly; a first attempt's refusal
      // reaches the launcher's receipt through `continueResumedRun`.
      const superseded =
        resumingOwnWait === undefined ? undefined : supersedingRefusal(error, resumingOwnWait);
      if (superseded) {
        reportSupersededResume(attempt, superseded);
        return;
      }
      throw error;
    }
    if (pending === undefined) return;
    if ((await awaitDurableWaitDeadline(host, pending.run.id, pending.wait)) === 'stop') return;
    attempt = await buildWaitResumeAttempt(host, pending.run, pending.wait);
    resumingOwnWait = pending.run.id;
  }
}

function reportSupersededResume(attempt: WaitResumeAttempt, refusal: ResumeRefusal): void {
  getLog().info(
    { runId: attempt.options.continuationRun?.id, workflowName: attempt.workflowName },
    'cli.wait_continuation_superseded'
  );
  // Without this line a wait continuation that lost its run to another process (often
  // `archon serve`) reads as a resume that stopped mid-dispatch.
  console.log(refusal.message);
}
