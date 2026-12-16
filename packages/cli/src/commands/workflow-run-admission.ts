import type { WorkflowHost } from '@archon/core/workflows/host-store';
import {
  prepareRunAiConfiguration,
  assertRunCredentials,
  type PreparedRunAiConfiguration,
} from '@archon/workflows/run-preflight';
import {
  resolveContinuationWorkflow,
  type ResolvedContinuation,
} from '@archon/workflows/run-source';
import { discoverWorkflowsWithConfig } from '@archon/workflows/workflow-discovery';
import { resolveWorkflowName, suggestWorkflowNames } from '@archon/workflows/router';
import {
  findWorkflowLoadError,
  type ResolvedWorkflow,
  type WorkflowLoadError,
  type WorkflowWithSource,
} from '@archon/workflows/schemas/workflow';
import type { WorkflowRun } from '@archon/workflows/schemas/workflow-run';
import { assertResumeCheckoutExists } from '@archon/workflows/store';
import { loadWorkflows } from './workflow-list';
import { assertInheritedWorkflowCodebase, type WorkflowRunOptions } from './workflow-shared';
import {
  assertCliWorkflowRequirementsMet,
  countWorkflowSources,
  emitDeprecationNotice,
  emitParseWarnings,
} from './workflow-run-preflight';
import { cliUserIdOf, resolveCliUser, type CliUser } from '../utils/cli-user';

/** One attempt of `executeResumedRun`, or a dry run's selection. */
export interface OwnedRunRequest {
  readonly host: WorkflowHost;
  readonly cwd: string;
  readonly workflowName: string;
  readonly userMessage: string;
  readonly options: WorkflowRunOptions;
  readonly detachedProcessOwner: boolean;
  /** A dry run's composed base-plus-local definitions. */
  readonly previewRoot?: string;
  readonly notifyResumeAccepted?: (runId: string) => void;
}

/** The workflow a run selected, and the run it continues when it is a resume. */
export interface RunSelection {
  /**
   * The run a resume continues. With a capture record it reads that record; without one it
   * is a run created before captures existed, and reads live source — the same legacy path
   * the executor takes for it.
   */
  readonly continuationRun: WorkflowRun | undefined;
  readonly workflow: ResolvedWorkflow;
  /** The discovery entry, for telemetry (its source) and parse warnings. */
  readonly workflowEntry: WorkflowWithSource | undefined;
}

/** A resumed run admitted to execute. */
export interface OwnedRunAdmission extends RunSelection {
  readonly continuationRun: WorkflowRun;
  /** `unresolved` only for a run whose row already records the user it runs as. */
  readonly cliUser: CliUser;
}

/**
 * Select the workflow a run executes. A resume executes the graph its run froze; a dry run
 * resolves the name from the cwd, or from the composed definitions it previews.
 */
export async function selectRunWorkflow(request: OwnedRunRequest): Promise<RunSelection> {
  const { workflowName } = request;
  const { continuationRun, continuation } = await locateContinuation(request);
  const { workflowEntries, errors } = await discoverRunWorkflows(request, continuation);

  // A continuation executes the graph it froze; only a dry run resolves by name.
  const workflow =
    continuation?.workflow ??
    resolveWorkflowName(
      workflowName,
      workflowEntries.map(ws => ws.workflow)
    );
  if (!workflow) throw workflowNotFoundError(workflowName, workflowEntries, errors);
  const workflowEntry = workflowEntries.find(ws => ws.workflow === workflow);

  // Keys this workflow's YAML declares that the engine drops (#2213). Written to
  // stderr, never stdout: in --json mode Pino is silenced and stdout must stay
  // exactly the machine-readable payload, so this is the ONLY channel that
  // reaches an agent driving runs through `--json`. Not gated on --quiet — a
  // dropped key can be a gate the author believes is protecting the run.
  emitParseWarnings(workflowEntry?.parseWarnings, workflow.name);
  emitDeprecationNotice(workflow);

  return { continuationRun, workflow, workflowEntry };
}

/**
 * Continuing an existing run: discover from the source it recorded, and take no new
 * capture. The MANIFEST supplies the settings those roots resolve under — building them
 * from defaults instead re-discovered a different DAG on any repo with a non-default
 * `commands.folder`, confidently rather than degraded, because a defined-but-default
 * config also suppresses discovery's live-config fallback.
 * Continuation goes through the shared entry point, like chat and web, so a change to the
 * shared path reaches CLI resume too.
 *
 * Every resume form (`resume --run <id>`, a continuation host's wake, parent auto-resume) arrives
 * with the run it continues already in hand; nothing here selects one.
 */
async function locateContinuation(request: OwnedRunRequest): Promise<{
  continuationRun: WorkflowRun | undefined;
  continuation: ResolvedContinuation | undefined;
}> {
  const { host, cwd, options } = request;
  const continuationRun = options.continuationRun;
  if (continuationRun === undefined) return { continuationRun, continuation: undefined };

  await assertInheritedWorkflowCodebase(host, continuationRun.codebase_id);
  // Before anything reads the run's checkout: codebase resolution on a removed
  // worktree fails with a raw git error that reads as a database fault.
  assertResumeCheckoutExists(continuationRun);
  const continuation = await resolveContinuationWorkflow(host.deps, continuationRun, cwd);
  return { continuationRun, continuation };
}

/**
 * A resolved continuation already discovered over its own roots; reusing that result is
 * what keeps a resume from paying digest verification and full discovery twice.
 */
async function discoverRunWorkflows(
  request: OwnedRunRequest,
  continuation: ResolvedContinuation | undefined
): Promise<{
  workflowEntries: readonly WorkflowWithSource[];
  errors: readonly WorkflowLoadError[];
}> {
  const { host, cwd, options } = request;
  const discoveryCwd = options.discoveryCwd ?? request.previewRoot ?? cwd;
  const { workflows: workflowEntries, errors } = continuation
    ? { workflows: continuation.workflows, errors: continuation.errors }
    : options.continuationRun
      ? // A run that predates source capture continues from live source, as admitted.
        await discoverWorkflowsWithConfig(
          discoveryCwd,
          host.deps.loadConfig,
          host.deps.providers,
          undefined,
          { admittedRun: true }
        )
      : await loadWorkflows(discoveryCwd);
  const sourceCounts = countWorkflowSources(workflowEntries);

  if (!options.json && !options.quiet) {
    console.log(
      `Discovery: root=${discoveryCwd} workflows=${String(workflowEntries.length)} ` +
        `bundled=${String(sourceCounts.bundled)} global=${String(sourceCounts.global)} ` +
        `project=${String(sourceCounts.project)} installed=${String(sourceCounts.installed)}`
    );
  }

  if (workflowEntries.length === 0 && errors.length === 0) {
    throw new Error('No workflows found in .archon/workflows/');
  }
  return { workflowEntries, errors };
}

function workflowNotFoundError(
  workflowName: string,
  workflowEntries: readonly WorkflowWithSource[],
  errors: readonly WorkflowLoadError[]
): Error {
  const loadError = findWorkflowLoadError(errors, workflowName);
  if (loadError) {
    return new Error(
      `Workflow '${workflowName}' failed to load: ${loadError.error}\n\nFix the YAML file and try again.`
    );
  }
  const suggestions = suggestWorkflowNames(
    workflowName,
    workflowEntries.map(entry => entry.workflow)
  );
  const suggestedWorkflows = suggestions.map(name => `  - ${name}`).join('\n');
  return new Error(
    `Workflow '${workflowName}' not found.\n\nDid you mean:\n${suggestedWorkflows || '  (none)'}`
  );
}

/**
 * Admit a resumed run to execute: it needs the run it continues, and the gates that must
 * refuse before its container restarts or any AI cost.
 */
export async function admitRunExecution(
  request: OwnedRunRequest,
  selection: RunSelection
): Promise<OwnedRunAdmission> {
  const { host, workflowName, cwd } = request;
  const { continuationRun, workflow } = selection;
  if (continuationRun === undefined) {
    throw new Error(
      `Cannot resume workflow '${workflowName}' at path '${cwd}': the run to continue was not found.`
    );
  }
  // A continued run runs as the user its row records, so this lookup may come back
  // unresolved; only the requirement gate below then refuses it.
  const cliUser = await resolveCliUser(cliId =>
    host.records.users.findOrCreateUserByPlatformIdentity('cli', cliId, cliId)
  );

  // Capability gate: hard-fail before any container restart or AI cost if the workflow
  // declares `requires: [github]` and the acting CLI user hasn't connected. No-op on solo
  // PAT installs. Mirrors the orchestrator gate (dispatchOrchestratorWorkflow) so CLI,
  // REST (via orchestrator), and chat dispatch enforce `requires: [github]` identically.
  await assertCliWorkflowRequirementsMet(host, workflow, cliUser);

  return { ...selection, continuationRun, cliUser };
}

/**
 * Prepare the resumed run's AI configuration from the checkout it executes in, restoring
 * what its row recorded, then check its native credentials there. A container run's
 * credentials are checked inside its container once it is back (`provisionWorkspace`).
 */
export async function prepareResumeAiConfiguration(
  request: OwnedRunRequest,
  admission: OwnedRunAdmission,
  {
    cwd,
    codebaseId,
    executesInContainer,
  }: { cwd: string; codebaseId: string | undefined; executesInContainer: boolean }
): Promise<PreparedRunAiConfiguration> {
  const { host } = request;
  const prepared = await prepareRunAiConfiguration(host.deps, admission.workflow, cwd, {
    configRoot: cwd,
    codebaseId,
    userId: cliUserIdOf(admission.cliUser),
    continuationRun: admission.continuationRun,
  });
  await assertRunCredentials(
    host.deps,
    prepared,
    executesInContainer ? 'pending-container' : { cwd }
  );
  return prepared;
}
