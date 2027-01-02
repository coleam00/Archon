/**
 * The workflows a start of a project can run, and those it cannot: what every list of a
 * project's workflows shows (the CLI, the API and the console, the chat assistant).
 *
 * There is no rule of its own here. The definitions are composed by the start's own code with
 * the base as last fetched (`withLayeredDefinitions`), which copy of a workflow counts is
 * `readBindingDefinitions`' decision, and whether its name starts anything is
 * `selectStartedWorkflow`'s. This asks them about every name and collects the answers.
 */
import { commitOf, lastFetchedAt, toBranchName, toRepoPath } from '@archon/git';
import { sameDirectory } from '@archon/paths/canonical-path';
import type {
  ListedDefinitions,
  NotStartableWorkflow,
} from '@archon/workflows/schemas/validation-result';
import {
  findWorkflowLoadError,
  type WorkflowLoadError,
  type WorkflowLoadResult,
  type WorkflowWithSource,
} from '@archon/workflows/schemas/workflow';
import { discoverWorkflowsWithConfig } from '@archon/workflows/workflow-discovery';
import {
  baseRefName,
  liveSourceRoots,
  loadablePackFolder,
  workflowSourceConfigFrom,
} from '@archon/workflows/workflow-source';
import { loadRepoConfig } from '../config/config-loader';
import { selectStartedWorkflow } from './binding-workflow';
import {
  bindingDefinitionsPlan,
  DefinitionSourceError,
  type DefinitionsProject,
  type LayeredDefinitionsInput,
  readBindingDefinitions,
  resolveDefinitionsBase,
  withLayeredDefinitions,
} from './definition-source';

type LoadConfig = Parameters<typeof discoverWorkflowsWithConfig>[1];

export interface ProjectWorkflows {
  /** What a start of the project can run, each in the copy its start reads. */
  workflows: readonly WorkflowWithSource[];
  errors: readonly WorkflowLoadError[];
  /** `recommendedWorkflows` of the project config a start reads, as written there. */
  recommended: readonly string[];
  notStartable: readonly NotStartableWorkflow[];
  /** Which files were read. Absent for a folder project, which is read as it is. */
  definitions?: ListedDefinitions;
}

/** One reading of a project's files, in the shape `readBindingDefinitions` decides on. */
interface ProjectRead {
  discovered: WorkflowLoadResult;
  recommended: readonly string[];
}

/** The base branch and the commit `read` was composed on. */
interface BaseRead {
  read: ProjectRead;
  remote: string | undefined;
  branch: string;
  commit: string;
  uncommitted: ListedDefinitions['uncommitted'];
}

/**
 * `project`'s workflows as a start reads them, with the base branch as last fetched: nothing is
 * fetched unless this repository never fetched it. `viewed` is the checkout the operator is in,
 * when it is another one of the project's: a start does not read it, so what only it holds is
 * named as such.
 *
 * When a start cannot read the project's files, `definitions.problem` says why and the workflows
 * that start anyway, those pinned in place, are still listed. It never falls back to the
 * checkout's list.
 */
export async function readProjectWorkflows(
  project: DefinitionsProject,
  loadConfig: LoadConfig,
  viewed: string = project.default_cwd
): Promise<ProjectWorkflows> {
  const checkout = project.default_cwd;
  const plan = bindingDefinitionsPlan(
    { isolation: { kind: 'worktree' } },
    checkout,
    project,
    undefined
  );
  if (plan.kind === 'directory') {
    const { discovered, recommended } = await readAsItIs(plan.root, loadConfig);
    const { workflows, errors } = discovered;
    return { workflows, errors, recommended, notStartable: [] };
  }

  const input = { ...plan.input, asLastFetched: true };
  const base = await readBase(input, loadConfig);
  const live =
    'refused' in base || !(await sitsOn(checkout, base.commit))
      ? await readAsItIs(checkout, loadConfig)
      : base.read;
  const elsewhere = (await sameDirectory(viewed, checkout))
    ? undefined
    : await readAsItIs(viewed, loadConfig);

  const ownPacks = new Map([
    ...(await ownPackWorkflows(viewed, elsewhere)),
    ...(await ownPackWorkflows(checkout, live)),
  ]);
  const workflows: WorkflowWithSource[] = [];
  const notStartable: NotStartableWorkflow[] = [];
  const reads = ['refused' in base ? undefined : base.read, live, elsewhere];
  const names = reads.flatMap(read => read?.discovered.workflows.map(w => w.workflow.name) ?? []);
  for (const name of new Set(names)) {
    const started = await startedAs(name, base, live);
    if ('workflow' in started) workflows.push(started);
    else notStartable.push({ name, ...(started.refusal ?? unseen(ownPacks.get(name))) });
  }

  const { discovered, recommended } = 'refused' in base ? live : base.read;
  return {
    workflows,
    errors: discovered.errors,
    recommended,
    notStartable,
    definitions: await listedDefinitions(input, base),
  };
}

async function readAsItIs(root: string, loadConfig: LoadConfig): Promise<ProjectRead> {
  return {
    discovered: await discoverWorkflowsWithConfig(root, loadConfig),
    recommended: (await loadRepoConfig(root)).recommendedWorkflows ?? [],
  };
}

async function readBase(
  input: LayeredDefinitionsInput,
  loadConfig: LoadConfig
): Promise<BaseRead | { refused: DefinitionSourceError }> {
  try {
    return await withLayeredDefinitions(input, async ({ root, definitions }) => {
      const { remote, branch, commit, local_files: uncommitted } = definitions;
      // The composed files are the source, and the checkout the working directory, as in a start.
      const roots = liveSourceRoots(root, workflowSourceConfigFrom(await loadConfig(root)));
      const read = {
        discovered: await discoverWorkflowsWithConfig(input.checkout, loadConfig, roots),
        recommended: (await loadRepoConfig(root)).recommendedWorkflows ?? [],
      };
      return { read, remote, branch, commit, uncommitted };
    });
  } catch (error) {
    if (error instanceof DefinitionSourceError) return { refused: error };
    throw error;
  }
}

/**
 * Whether the checkout as it is holds what was composed on `commit`: it is on that commit, so
 * its uncommitted files are the only layer. Not for a folder that is itself a pack, whose root
 * files no start composes.
 */
async function sitsOn(checkout: string, commit: string): Promise<boolean> {
  return (
    (await commitOf(toRepoPath(checkout), 'HEAD')) === commit &&
    (await loadablePackFolder(checkout)) === null
  );
}

/** The entry a start of `name` runs, or why it runs none; no reason when it finds no such name. */
async function startedAs(
  workflowName: string,
  base: BaseRead | { refused: DefinitionSourceError },
  live: ProjectRead
): Promise<WorkflowWithSource | { refusal?: Omit<NotStartableWorkflow, 'name'> }> {
  let read: ProjectRead;
  try {
    read = await readBindingDefinitions(
      { workflowName },
      async () => {
        if ('refused' in base) throw base.refused;
        return base.read;
      },
      async () => live
    );
  } catch (error) {
    if (!(error instanceof DefinitionSourceError)) throw error;
    return { refusal: { reason: 'refused', message: error.message } };
  }
  const started = selectStartedWorkflow({ workflowName }, read.discovered);
  if ('workflow' in started) return started;
  return findWorkflowLoadError(read.discovered.errors, workflowName) === undefined
    ? {}
    : { refusal: { reason: 'refused', message: started.refused } };
}

/** Why no start sees a workflow, which is part of the pack at `packFolder` when that is given. */
function unseen(packFolder: string | undefined): Omit<NotStartableWorkflow, 'name'> {
  return packFolder === undefined
    ? { reason: 'branch_only', message: 'only on your branch; a start does not see it' }
    : {
        // The pack may well be on the base branch too, so it is not "only on your branch".
        reason: 'refused',
        message:
          "part of the workflow pack this folder is, which a start of the project does not read; 'archon workflow try " +
          `--source ${packFolder}' runs it`,
      };
}

/** The workflows of the pack that the folder `root` itself is, each with that folder. */
async function ownPackWorkflows(
  root: string,
  read: ProjectRead | undefined
): Promise<[name: string, folder: string][]> {
  const pack = read === undefined ? null : await loadablePackFolder(root);
  if (read === undefined || pack === null) return [];
  return read.discovered.workflows
    .filter(({ workflow }) => workflow.pack?.key === pack.name)
    .map(({ workflow }) => [workflow.name, root]);
}

async function listedDefinitions(
  input: LayeredDefinitionsInput,
  base: BaseRead | { refused: DefinitionSourceError }
): Promise<ListedDefinitions> {
  const { checkout } = input;
  const named = 'refused' in base ? await refusedBase(input) : base;
  const at = {
    checkout,
    base: named === undefined ? null : baseRefName(named),
    remote: named?.remote ?? null,
    // Read last: composing may just have fetched a base this repository never had.
    fetchedAt:
      named?.remote === undefined
        ? null
        : ((
            await lastFetchedAt(toRepoPath(checkout), named.remote, toBranchName(named.branch))
          )?.toISOString() ?? null),
  };
  return 'refused' in base
    ? { ...at, commit: null, uncommitted: null, problem: base.refused.message }
    : { ...at, commit: base.commit, uncommitted: base.uncommitted };
}

/** The base branch of a project whose files cannot be composed; undefined when it has none. */
async function refusedBase(
  input: LayeredDefinitionsInput
): Promise<{ remote: string | undefined; branch: string } | undefined> {
  try {
    return await resolveDefinitionsBase(input);
  } catch (error) {
    // The same refusal that `problem` already carries.
    if (error instanceof DefinitionSourceError) return undefined;
    throw error;
  }
}
