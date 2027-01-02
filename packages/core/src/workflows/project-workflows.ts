/**
 * The workflows a start of a project can run, and those it cannot: what every list of a
 * project's workflows shows (the CLI, the API and the console, the chat assistant).
 *
 * There is no rule of its own here. The definitions are composed by the start's own code with
 * the base as last fetched (`withLayeredDefinitions`), which copy of a workflow counts is
 * `readBindingDefinitions`' decision, and whether its name starts anything is
 * `selectStartedWorkflow`'s. This asks them about every name and collects the answers.
 */
import { readdir } from 'node:fs/promises';
import { join, relative, sep } from 'node:path';
import { commitOf, lastFetchedAt, toBranchName, toRepoPath } from '@archon/git';
import { getWorkflowFolderSearchPaths } from '@archon/paths/archon-paths';
import { sameDirectory } from '@archon/paths/canonical-path';
import { isMissingPathError } from '@archon/paths/missing-path';
import type {
  ListedDefinitions,
  NotStartableWorkflow,
} from '@archon/workflows/schemas/validation-result';
import {
  findWorkflowLoadError,
  type WorkflowLoadError,
  type WorkflowLoadResult,
  type WorkflowWithSource,
  workflowLoadErrorName,
} from '@archon/workflows/schemas/workflow';
import { discoverWorkflowsWithConfig } from '@archon/workflows/workflow-discovery';
import {
  baseRefName,
  liveSourceRoots,
  loadablePackFolder,
  readWorkflowPackManifest,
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
  root: string;
  discovered: WorkflowLoadResult;
  recommended: readonly string[];
  /** What its workflow folder holds, as `/`-separated paths below it. */
  files: readonly string[];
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

  const startReads = 'refused' in base ? live : base.read;
  const beside = elsewhere === undefined ? [live] : [live, elsewhere];
  const unseen = new Map((await Promise.all(beside.map(unseenIn))).flat());
  const workflows: WorkflowWithSource[] = [];
  const notStartable = new Map<string, NotStartableWorkflow>();
  const names = new Set(
    [startReads, ...beside].flatMap(read => read.discovered.workflows.map(w => w.workflow.name))
  );
  for (const name of names) {
    const entry = await startedAs(name, base, live, unseen.get(name));
    if (entry === undefined) continue;
    if ('workflow' in entry) workflows.push(entry);
    else notStartable.set(name, entry);
  }
  // By file, never by asking whether its name starts: another file may have that name.
  for (const entry of unloadable(beside, startReads, names)) notStartable.set(entry.name, entry);

  return {
    workflows,
    errors: startReads.discovered.errors,
    recommended: startReads.recommended,
    notStartable: [...notStartable.values()],
    definitions: await listedDefinitions(input, base),
  };
}

async function readAsItIs(root: string, loadConfig: LoadConfig): Promise<ProjectRead> {
  return {
    root,
    discovered: await discoverWorkflowsWithConfig(root, loadConfig),
    recommended: (await loadRepoConfig(root)).recommendedWorkflows ?? [],
    files: await workflowFiles(root),
  };
}

function workflowFolder(root: string): string {
  const [folder = ''] = getWorkflowFolderSearchPaths();
  return join(root, folder);
}

async function workflowFiles(root: string): Promise<string[]> {
  try {
    const paths = await readdir(workflowFolder(root), { recursive: true });
    return paths.map(path => path.replaceAll(sep, '/'));
  } catch (error) {
    if (isMissingPathError(error)) return [];
    throw error;
  }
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
        root,
        discovered: await discoverWorkflowsWithConfig(input.checkout, loadConfig, roots),
        recommended: (await loadRepoConfig(root)).recommendedWorkflows ?? [],
        files: await workflowFiles(root),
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
 * its uncommitted files are the only layer. Not for a folder that is itself a pack, or has a pack
 * manifest that does not read: no start composes its root files.
 */
async function sitsOn(checkout: string, commit: string): Promise<boolean> {
  return (
    (await commitOf(toRepoPath(checkout), 'HEAD')) === commit &&
    (await readWorkflowPackManifest(checkout).catch(() => null)) === undefined
  );
}

/**
 * The entry a start of `name` runs, or why it runs none: the start's own refusal, else why it does
 * not see the name. Undefined for a name of another scope that a start does not find, such as a
 * bundled workflow that the base's config hides.
 */
async function startedAs(
  name: string,
  base: BaseRead | { refused: DefinitionSourceError },
  live: ProjectRead,
  unseen: Reason | undefined
): Promise<WorkflowWithSource | NotStartableWorkflow | undefined> {
  let read: ProjectRead;
  try {
    read = await readBindingDefinitions(
      { workflowName: name },
      async () => {
        if ('refused' in base) throw base.refused;
        return base.read;
      },
      async () => live
    );
  } catch (error) {
    if (!(error instanceof DefinitionSourceError)) throw error;
    return { name, reason: 'refused', message: error.message };
  }
  const started = selectStartedWorkflow({ workflowName: name }, read.discovered);
  if ('workflow' in started) return started;
  if (findWorkflowLoadError(read.discovered.errors, name) !== undefined)
    return { name, reason: 'refused', message: started.refused };
  return unseen && { name, ...unseen };
}

type Reason = Omit<NotStartableWorkflow, 'name'>;

const BRANCH_ONLY: Reason = {
  reason: 'branch_only',
  message: 'only on your branch; a start does not see it',
};

/** The pack may well be on the base branch too, so its workflows are not "only on your branch". */
const ofPackFolder = (root: string): Reason => ({
  reason: 'refused',
  message:
    "part of the workflow pack this folder is, which a start of the project does not read; 'archon workflow try " +
    `--source ${root}' runs it`,
});

/** Why no start sees the project workflows `read` loaded, for the names a start does not find. */
async function unseenIn({ root, discovered }: ProjectRead): Promise<[name: string, Reason][]> {
  const pack = await loadablePackFolder(root);
  return discovered.workflows
    .filter(({ source }) => source === 'project')
    .map(({ workflow }) => [
      workflow.name,
      pack !== null && workflow.pack?.key === pack.name ? ofPackFolder(root) : BRANCH_ONLY,
    ]);
}

/**
 * The project files that do not load in `reads` and that no start reads, each with its load
 * error. Of a file a start reads too, the start's own copy counts. An entry has the name its file
 * declares, or that of the file when something else has the declared one (`names`, or another
 * entry), as after copying a workflow and not renaming it. The file's extension stays on when
 * something has the name without it too, so an entry never has the name of another workflow.
 */
function unloadable(
  reads: readonly ProjectRead[],
  startReads: ProjectRead,
  names: ReadonlySet<string>
): NotStartableWorkflow[] {
  // By place, so a file that two checkouts hold counts once: as the last one has it.
  const broken = new Map<string, { read: ProjectRead; error: WorkflowLoadError }>();
  for (const read of reads) {
    for (const place of read.files) broken.delete(place);
    for (const error of read.discovered.errors) {
      if (error.source === 'project') broken.set(placeOf(read, error), { read, error });
    }
  }
  for (const place of startReads.files) broken.delete(place);
  const declared = [...broken.values()].map(({ error }) => workflowLoadErrorName(error));
  const used = new Set([...names, ...declared]);
  return [...broken].map(([place, { read, error }]) => {
    let name = workflowLoadErrorName(error);
    if (names.has(name) || declared.filter(other => other === name).length > 1) {
      const stem = place.replace(/\.ya?ml$/, '');
      name = used.has(stem) ? place : stem;
      used.add(name);
    }
    // A file outside the workflow folder is one of the pack that the checkout itself is.
    const { reason, message } = read.files.includes(place) ? BRANCH_ONLY : ofPackFolder(read.root);
    return {
      name,
      reason,
      message: `${message}. It does not load either: ${error.error}`,
    };
  });
}

/** What a load error is about, as `ProjectRead.files` names it. */
function placeOf({ root }: ProjectRead, { path, filename }: WorkflowLoadError): string {
  return path === undefined ? filename : relative(workflowFolder(root), path).replaceAll(sep, '/');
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
