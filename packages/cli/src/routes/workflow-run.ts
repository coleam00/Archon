import { resolve } from 'path';
import { RUN_PROJECT_CONFLICT_FLAGS } from '../dispatch-guards';
import { DETACHED_RUN_OWNER_ENV, DETACHED_LAUNCH_TOKEN_ENV } from '../utils/detached-run-control';
import { fail, isPathDirectory } from './context';
import type { WorkflowRoute } from './workflow';
import type { WorkflowRun } from '@archon/workflows/schemas/workflow-run';
import type { WorkflowRunOptions } from '../commands/workflow-shared';
import type { RunRestart } from '../commands/workflow-run-restart';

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
async function resolveWorkflowSource(route: WorkflowRoute): Promise<string | undefined | 1> {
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
  { host, values, json }: WorkflowRoute,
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

async function resolveRunProject(route: WorkflowRoute): Promise<string | undefined | 1> {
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
  { values, cwd, json, detachedRunConfig }: WorkflowRoute,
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
    pauseAtGates: values['pause-at-gates'] as boolean | undefined,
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

export async function runWorkflowRun(route: WorkflowRoute): Promise<number> {
  const { positionals, values, json } = route;
  const workflowName = positionals[2];
  const resumeRunId = values['internal-resume-run'] as string | undefined;
  if (resumeRunId !== undefined) {
    // A resume's detached owner (`cliContinueRun`): the run's record names what it continues.
    await route.commands.continueResumedRun(route.host, resumeRunId);
    return 0;
  }
  if (!workflowName) {
    if (values.supersedes !== undefined) return await runRestart(route);
    return await fail(
      json,
      'Usage: archon workflow run <name> [message]  (or: archon workflow run --supersedes <run-id>)'
    );
  }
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

/** The flags whose values a nameless `--supersedes` takes from the run's record. */
const RESTART_RECORD_FLAGS = [
  'input',
  'input-file',
  'workflow-source',
  'adopt',
  'from',
  'from-branch',
] as const;

/** The first flag the nameless `--supersedes` form refuses, as its refusal. */
async function restartFlagConflict(values: Record<string, unknown>): Promise<string | undefined> {
  const supplied = RESTART_RECORD_FLAGS.find(flag => values[flag] !== undefined);
  if (supplied) {
    return (
      `Error: --supersedes without a workflow name takes --${supplied} from the run it supersedes.\n` +
      `  Name the workflow to pass --${supplied}.`
    );
  }
  return worktreeFlagConflict(values);
}

/**
 * The directory a restart starts from. Without `--project` it is the failed run's project:
 * the invoking directory when that resolves to the run's project (a clone keeps its
 * uncommitted definitions), else the project's registered checkout, as though the line
 * were pasted there.
 */
async function restartCwd(route: WorkflowRoute, failed: WorkflowRun): Promise<string> {
  const { host, effectiveCwd } = route;
  if (!failed.codebase_id) return effectiveCwd;
  const { findLaunchCodebase } = await import('../commands/workflow-isolation');
  const here = await findLaunchCodebase(host, effectiveCwd, {});
  if (here.codebase?.id === failed.codebase_id) return effectiveCwd;
  const project = await host.records.codebases.getCodebase(failed.codebase_id);
  if (!project) throw new Error(`Run ${failed.id} ran in a project that no longer exists.`);
  return project.default_cwd;
}

/**
 * The run `--supersedes` names, which both forms start from: the nameless form takes its
 * whole record, the named form its inputs when it names the same workflow. A full run id is resolved in its own run's
 * project, so it restarts from any directory; a prefix, in the launch project as the
 * start resolves it.
 */
async function supersededRun(route: WorkflowRoute, codebaseId: string | undefined) {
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

/**
 * Set the config and lane the record gives a restart: the run's recorded config, then adopt
 * a continue hand-off, else supersede.
 */
async function applyRestartLane(
  host: WorkflowRoute['host'],
  options: WorkflowRunOptions,
  restart: RunRestart,
  failed: WorkflowRun
): Promise<void> {
  // The config the run recorded, read as `--config-from-run` reads it, rather than the
  // item's latest, on either lane: its layer, and with it the AI configuration it ran on
  // (see `replayedRun`), not an adopted run's. An explicit config flag wins.
  if (options.configPath === undefined) options.configFromRun ??= failed.id;
  const { lane } = restart;
  if (lane.kind === 'adopt') {
    options.adoptRunId = lane.runId;
    options.supersedesRunId = undefined;
    // An adoption would take the hand-off run's item; the restart stays on the failed run's.
    if (options.item === undefined && failed.item_id) {
      options.item = (await host.deps.store.getItem(failed.item_id))?.key;
    }
    return;
  }
  options.supersedesRunId = lane.runId;
  options.fromBranch = lane.copyHandoff?.commit;
  options.checkoutHandoff = lane.copyHandoff;
  // An explicit --base wins; --no-worktree runs in place, where a base has no effect.
  if (!options.noWorktree) options.baseBranch ??= restart.baseBranch;
}

/**
 * `workflow run --supersedes <run-id>` with no workflow name: start the run again as its
 * record describes it, with its workflow, message, inputs, definitions source, run config
 * and lane (see `restartOfRun` and `applyRestartLane`). This is the line `workflow resume`
 * prints for a run that failed before its checkout was prepared; it holds only the run id,
 * so it pastes into any shell.
 * With `--detach` the launcher hands its child only the run id (`restartOf`), and the child
 * re-enters this function, so both forms start the run from the same record.
 */
async function runRestart(route: WorkflowRoute): Promise<number> {
  const { host, values, json } = route;
  const conflict = await restartFlagConflict(values);
  if (conflict) return await fail(json, conflict);
  const codebaseId = await resolveRunProject(route);
  if (codebaseId === 1) return 1;
  const failed = await supersededRun(route, codebaseId);
  const { restartOfRun } = await import('../commands/workflow-run-restart');
  const restart = restartOfRun(failed);
  if (restart.workflowSource !== undefined) {
    const sourceConflict = workflowSourceConflict(values);
    if (sourceConflict) return await fail(json, sourceConflict);
    if (!(await isPathDirectory(restart.workflowSource))) {
      return await refuseRunStartup(
        route,
        `Error: run ${failed.id} read its workflow from ${restart.workflowSource}, which is no longer a directory.`
      );
    }
  }
  const options: WorkflowRunOptions = buildRunOptions(
    route,
    restart.workflowSource,
    codebaseId,
    undefined
  );
  options.recordedInputs = restart.inputs;
  options.restartOf = failed.id;
  await applyRestartLane(host, options, restart, failed);
  await route.commands.workflowRunCommand(
    host,
    codebaseId === undefined ? await restartCwd(route, failed) : route.effectiveCwd,
    restart.workflowName,
    restart.userMessage,
    options
  );
  return 0;
}
