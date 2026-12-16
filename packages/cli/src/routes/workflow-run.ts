import { resolve } from 'path';
import { RUN_PROJECT_CONFLICT_FLAGS } from '../dispatch-guards';
import { DETACHED_RUN_OWNER_ENV, DETACHED_LAUNCH_TOKEN_ENV } from '../utils/detached-run-control';
import type { WorkflowHost } from '@archon/core/workflows/host-store';
import { fail, isPathDirectory } from './context';
import type { WorkflowCommandRoute } from './workflow';
import type { WorkflowRunOptions } from '../commands/workflow-shared';

/** `workflow run` with its command module loaded and the full host its run starts on. */
export type WorkflowRunRoute = WorkflowCommandRoute & { host: WorkflowHost };

/**
 * `workflow run`'s host. A run starts on the engine in this process, so it is the full workflow
 * host, one that executes workflows: its deps capture GitHub App auth when built, and a
 * misconfigured App fails here, before any run row exists.
 */
export async function withRunHost(route: WorkflowCommandRoute): Promise<WorkflowRunRoute> {
  const { createCliWorkflowHost } = await import('../utils/workflow-host');
  return {
    ...route,
    host: await createCliWorkflowHost({ forgeTrustedEnv: route.forgeTrustedEnv }),
  };
}

/** The first refusal among the worktree flags `workflow run` cannot combine (`worktreeFlagRefusal`). */
async function worktreeFlagConflict(values: Record<string, unknown>): Promise<string | undefined> {
  const { worktreeFlagRefusal } = await import('../commands/workflow-run-preflight');
  const refusal = worktreeFlagRefusal({
    branchName: values.branch as string | undefined,
    fromBranch:
      (values.from as string | undefined) ?? (values['from-branch'] as string | undefined),
    baseBranch: values.base as string | undefined,
    noWorktree: values['no-worktree'] as boolean | undefined,
  });
  return refusal === undefined ? undefined : `Error: ${refusal}`;
}

// `--workflow-source` picks the authoring directory of a fresh run.
function workflowSourceConflict(values: Record<string, unknown>): string | undefined {
  if (values.container) {
    // A container run executes inside the container, which mounts the folder
    // project and nothing else. The capture lives outside that mount, so a
    // separate source root could be frozen but never read — the run would
    // fail looking for its own commands. Refuse the combination rather than
    // ship a flag that silently does not apply.
    return (
      'Error: --workflow-source and --container are mutually exclusive.\n' +
      '  A container run reads source from the project it mounts.\n' +
      '  Run without --container to execute source from another directory.'
    );
  }
  return undefined;
}

/** Resolves `--workflow-source`, or returns the exit code of its refusal. */
async function resolveWorkflowSource(route: WorkflowRunRoute): Promise<string | undefined | 1> {
  const { values, json } = route;
  const workflowSourceFlag = values['workflow-source'] as string | undefined;
  if (workflowSourceFlag === undefined) return undefined;
  const conflict = workflowSourceConflict(values);
  if (conflict) return await fail(json, conflict);
  const workflowSource = resolve(workflowSourceFlag);
  if (!(await isPathDirectory(workflowSource))) {
    return await refuseRunStartup(
      route,
      `Error: --workflow-source is not a directory: ${workflowSource}\n` +
        '  Point it at the checkout holding .archon/workflows/.'
    );
  }
  return workflowSource;
}

async function refuseRunStartup(
  { host, values, json }: WorkflowRunRoute,
  message: string
): Promise<1> {
  const { recordDetachedChildStartupFailure } = await import('../commands/workflow-detach');
  await recordDetachedChildStartupFailure(
    host,
    {
      detachedRunId: values['internal-detached-run-id'] as string | undefined,
      detachedProcessOwner: process.env[DETACHED_RUN_OWNER_ENV] === '1',
      launchToken: process.env[DETACHED_LAUNCH_TOKEN_ENV],
    },
    new Error(message)
  );
  return await fail(json, message);
}

async function resolveRunProject(route: WorkflowRunRoute): Promise<string | undefined | 1> {
  const { values, host } = route;
  const project = values.project as string | undefined;
  if (project === undefined) return undefined;
  const refuse = (message: string): Promise<1> => refuseRunStartup(route, message);
  for (const flag of RUN_PROJECT_CONFLICT_FLAGS) {
    if (values[flag] !== undefined && values[flag] !== false) {
      return await refuse(`Error: --project cannot be combined with --${flag}.`);
    }
  }
  const { ambiguousProjectNameMessage, resolveProjectReference } = await import(
    '@archon/core/services/project-reference'
  );
  try {
    const reference = resolveProjectReference(
      await host.records.codebases.listCodebaseClaims(),
      project
    );
    if (reference.kind === 'not_found') {
      return await refuse(
        `Error: Project '${project}' is not registered. Use archon project list to find a registered repository.`
      );
    }
    if (reference.kind === 'ambiguous')
      return await refuse(`Error: ${ambiguousProjectNameMessage(project, reference.candidates)}`);
    const codebase = await host.records.codebases.getCodebase(reference.project.id);
    if (!codebase) return await refuse(`Error: Project '${project}' no longer exists.`);
    if (codebase.kind !== 'repo') {
      return await refuse(
        'Error: --project requires a registered repository; folder projects run from their registered directory.'
      );
    }
    return codebase.id;
  } catch (error) {
    return await refuse(
      `Error: Cannot select registered project '${project}': ${error instanceof Error ? error.message : String(error)}\nUse archon project list to find a registered repository.`
    );
  }
}

/**
 * Parse `--input-file name=path` with the `--input` grammar and resolve each path from the
 * invocation's `--cwd`, as `--config` is. The cwd the run receives is normalized to the
 * repository root, so resolving later would read `<root>/item.txt` for `--cwd <root>/briefs`.
 */
async function resolveInputFilePaths(
  cwd: string,
  assignments: string[] | undefined
): Promise<Record<string, string> | undefined> {
  if (!assignments) return undefined;
  const { parseInputAssignments } = await import('@archon/workflows/workflow-inputs');
  return Object.fromEntries(
    Object.entries(parseInputAssignments(assignments, 'path')).map(([name, path]) => [
      name,
      resolve(cwd, path),
    ])
  );
}

function buildRunOptions(
  { values, cwd, json, detachedRunConfig }: WorkflowRunRoute,
  workflowSource: string | undefined,
  codebaseId: string | undefined,
  inputFiles: Record<string, string> | undefined
) {
  return {
    codebaseId,
    branchName: values.branch as string | undefined,
    fromBranch:
      (values.from as string | undefined) ?? (values['from-branch'] as string | undefined),
    baseBranch: values.base as string | undefined,
    registrationBaseBranch: values['base-branch'] as string | undefined,
    adoptRunId: values.adopt as string | undefined,
    supersedesRunId: values.supersedes as string | undefined,
    item: values.item as string | undefined,
    // `--workflow-source` selects WHERE the workflow is read from; `--cwd`
    // continues to select what it acts on. Reusing `discoveryCwd` keeps one
    // internal concept: the directory discovery searches, which the run then
    // freezes as its source.
    discoveryCwd: workflowSource,
    noWorktree: values['no-worktree'] as boolean | undefined,
    folder: values.folder as boolean | undefined,
    container: values.container as boolean | undefined,
    quiet: values.quiet as boolean | undefined,
    verbose: values.verbose as boolean | undefined,
    // Stable scope for persist_session across separate CLI invocations. Without
    // it each run gets a fresh conversation UUID, so persisted sessions never
    // resume between runs (they only resume within chat/REST, which reuse a
    // conversation). Pass the same id on each run to opt into cross-run resume.
    conversationId: values['conversation-id'] as string | undefined,
    detach: values.detach as boolean | undefined,
    noWait: values['no-wait'] as boolean | undefined,
    json,
    dryRun: values['dry-run'] as boolean | undefined,
    stubsPath: values.stubs as string | undefined,
    stubsInitPath: values['stubs-init'] as string | undefined,
    defaultStubs: values['default-stubs'] as boolean | undefined,
    execCode: values['exec-code'] as boolean | undefined,
    // Raw `name=value` assignments; parsed at the invocation gate (#2554).
    inputs: values.input as string[] | undefined,
    inputFiles,
    modelAssignments: values.model as string[] | undefined,
    configPath: typeof values.config === 'string' ? resolve(cwd, values.config) : undefined,
    configFromRun: values['config-from-run'] as string | undefined,
    detachedRunConfig,
    detachedRunId: values['internal-detached-run-id'] as string | undefined,
    detachedWorktreeIdentifier: values['internal-detached-worktree-identifier'] as
      | string
      | undefined,
  };
}

export async function runWorkflowRun(route: WorkflowCommandRoute): Promise<number> {
  const resumeRunId = route.values['internal-resume-run'] as string | undefined;
  if (resumeRunId !== undefined) {
    // A resume's detached owner (`cliContinueRun`): the run's record names what it continues.
    await route.commands.cliContinueResumedRun(resumeRunId, route.forgeTrustedEnv);
    return 0;
  }
  return await startWorkflowRun(await withRunHost(route));
}

/** `workflow run <name>`: a fresh, adopted or superseding run, on the route's host. */
export async function startWorkflowRun(route: WorkflowRunRoute): Promise<number> {
  const { positionals, values, json } = route;
  const workflowName = positionals[2];
  if (!workflowName) return await fail(json, 'Usage: archon workflow run <name> [message]');
  const userMessage = positionals.slice(3).join(' ') || '';
  const worktreeConflict = await worktreeFlagConflict(values);
  if (worktreeConflict) return await fail(json, worktreeConflict);
  const codebaseId = await resolveRunProject(route);
  if (codebaseId === 1) return 1;
  const workflowSource = await resolveWorkflowSource(route);
  if (workflowSource === 1) return 1;
  const inputFiles = await resolveInputFilePaths(
    route.cwd,
    values['input-file'] as string[] | undefined
  );
  const options: WorkflowRunOptions = buildRunOptions(
    route,
    workflowSource,
    codebaseId,
    inputFiles
  );
  if (values.supersedes !== undefined) {
    // Only a restart of the same workflow inherits: another workflow declares other inputs,
    // so a stage started over a run takes the inputs typed for it alone.
    const superseded = await supersededRun(route, codebaseId);
    if (superseded.workflow_name === workflowName) {
      const { readSubrunMetadata } = await import('@archon/workflows/schemas/run-metadata');
      options.recordedInputs = readSubrunMetadata(superseded.metadata).inputs;
    }
  }
  await route.commands.workflowRunCommand(
    route.host,
    route.effectiveCwd,
    workflowName,
    userMessage,
    options
  );
  return 0;
}

/**
 * The run `--supersedes` names, whose recorded inputs the start inherits when it names the
 * same workflow. A full run id is resolved in its own run's project; a prefix, in the launch
 * project as the start resolves it.
 */
async function supersededRun(route: WorkflowRunRoute, codebaseId: string | undefined) {
  const { findLaunchCodebase } = await import('../commands/workflow-isolation');
  const { resolveContinuationDeclaration } = await import('../commands/workflow-run-preflight');
  const { isFullRunId } = await import('@archon/core/workflows/run-id');
  const reference = route.values.supersedes as string;
  const recorded = isFullRunId(reference)
    ? ((await route.host.deps.store.getWorkflowRun(reference))?.codebase_id ?? undefined)
    : undefined;
  const { codebase } = await findLaunchCodebase(route.host, route.effectiveCwd, {
    codebaseId: codebaseId ?? recorded,
  });
  const declaration = await resolveContinuationDeclaration(
    route.host,
    { supersedesRunId: route.values.supersedes as string },
    codebase
  );
  if (!declaration || !('superseded' in declaration)) {
    throw new Error('Expected --supersedes to resolve the run it supersedes.');
  }
  return declaration.superseded;
}
