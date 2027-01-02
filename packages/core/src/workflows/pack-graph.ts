/**
 * The stage graph of one pack as this install has it (`buildPackGraph`), read for the
 * project at `cwd`: the pack's workflows discovered from there (or from `workflowSource`,
 * as a binding's `launch.discoveryCwd` discovers them), which copy of the pack that was
 * and the other copies in reach (`packCopies`), its declared bindings, and the
 * run-ended and asks-settled trigger files whose binding launches in that project, each
 * checked as `trigger check` checks it, and the files that do not read beside them. `rules`
 * are the registered rules of every kind, with the models their stages' roles run on
 * (`readPackRules`). The CLI's `archon pack graph` and `GET /api/packs/{pack}/graph` both
 * read it here.
 */
import { loadStoreSelection } from '../config/store-selection';
import { FileStoreUnsupportedError } from '@archon/workflows/file-store';
import {
  PackSettingsError,
  packSettingsFile,
  readProjectPackSettings,
  validateProjectPackSettings,
  type PackSettingsSource,
} from '@archon/workflows/pack-settings';
import { loadPackMetricViews } from '@archon/workflows/metric-views';
import {
  checkGroups,
  exitProblem,
  loadPackDocument,
  ungroupedStages,
} from '@archon/workflows/pack-document';
import {
  buildPackGraph,
  graphLink,
  nearestPackBindings,
  packCopies,
  packStages,
  packWorkflowIdentities,
  packWorkflows,
  type InstalledArrow,
  type PackGraph,
} from '@archon/workflows/pack-graph';
import type { WorkflowPack } from '@archon/workflows/schemas/pack-settings';
import type {
  ResolvedWorkflow,
  WorkflowLoadResult,
  WorkflowWithSource,
} from '@archon/workflows/schemas/workflow';
import type { TriggerFileReport } from '@archon/workflows/schemas/run-metadata';
import { discoverWorkflowsWithConfig } from '@archon/workflows/workflow-discovery';
import {
  DEFAULT_WORKFLOW_SOURCE_CONFIG,
  explicitSourceRoots,
  type LiveWorkflowSourceRoots,
  liveSourceRoots,
  looseFilesOfPack,
} from '@archon/workflows/workflow-source';
import { withOneDefinitionsRead } from './definition-source';
import { type RunPackSettingsView, withRunPackSettings } from './run-pack-settings';
import { type PackRulesDeps, readPackRules, rulePlace } from './pack-rules';
import { readOnBindings, type OnBinding } from './run-ended';
import { onBindingCheck } from './on-binding-checks';
import {
  followsPack,
  readRegisteredBindings,
  type OnBindingFile,
  type OnBindings,
} from './trigger-files';

interface GraphDeps extends PackRulesDeps {
  /**
   * Live discovery from a root. A server passes `createDiscoveryCache`'s, which keeps the
   * result while the files discovery reads are unchanged; without it every read discovers.
   * Not used for a `workflowSource` that is a pack folder.
   */
  discover?: (root: string) => Promise<WorkflowLoadResult>;
}

/**
 * Each resource the registered arrows start work on, with its stages and the capacity their
 * files declare. Its limit, holders and queue are `capacity list`'s, not the graph's.
 */
function packCapacity(installed: readonly InstalledArrow[]): PackGraph['capacity'] {
  const resources = [...new Set(installed.map(arrow => arrow.resource))];
  return resources.map(resource => {
    const arrows = installed.filter(arrow => arrow.resource === resource);
    return {
      resource,
      stages: [...new Set(arrows.map(arrow => arrow.launchWorkflow))],
      declared: arrows.find(arrow => arrow.capacity !== null)?.capacity ?? null,
    };
  });
}

/**
 * The arrow an installed file draws: where it starts, as the file spells it, and the link it
 * starts its stage over, null for a same-item start. `readsRole` says whether what it starts
 * may be no step of its item: an asks arrow starts on answers, so that role is never read. A
 * run-failed file is the deployment's reaction to a failure, which no pack declares, so it
 * draws none; `trigger check` lists it.
 */
function arrowOf(
  file: OnBinding,
  all: readonly OnBindingFile[],
  packKey: string
): (Pick<InstalledArrow, 'from' | 'linked'> & { readsRole: boolean }) | undefined {
  switch (file.kind) {
    case 'runEnded': {
      const { workflowName, outcome, linked, inputs } = file.trigger;
      return {
        from: { stage: workflowName, outcome },
        linked: graphLink(linked, inputs),
        readsRole: true,
      };
    }
    case 'asksSettled': {
      const { workflowName, settled, option } = file.trigger;
      return {
        from: { stage: workflowName, settled, ...(option === undefined ? {} : { option }) },
        linked: null,
        readsRole: false,
      };
    }
    case 'limitUsedUp': {
      const limit = file.trigger.limit;
      const limited = all.find(other => other.binding.limit?.name === limit);
      return {
        from: {
          stage: limited?.binding.launch.workflowName ?? limit,
          limit: limited?.pack?.key === packKey ? limited.pack.binding : limit,
        },
        linked: null,
        readsRole: true,
      };
    }
    case 'runFailed':
      return undefined;
  }
}

/**
 * The run-ended and asks-settled files that touch the pack and launch in `project`, each with
 * what keeps the engine from starting it. `touches` says whether a workflow name is one of
 * the pack's: a stage, or a name its declared bindings use, so a file about a stage that
 * failed to load still shows. A file another pack wrote names that pack's own workflows at both
 * ends, so it is left out whatever their names. `unread` are the files that do not read and may
 * touch the pack: they name one of its workflows loosely, or none a reader can tell.
 */
async function installedArrows(
  read: OnBindings,
  project: string,
  packKey: string,
  touches: (workflowName: string) => boolean,
  deps: GraphDeps
): Promise<{ arrows: InstalledArrow[]; unread: TriggerFileReport[] }> {
  const unread = read.unread
    .filter(
      file => file.loose.on?.workflowName === undefined || touches(file.loose.on.workflowName)
    )
    .map(({ file, reason, fix }) => ({ file, reason, fix }));
  const hasLimitUsedUp = read.bindings.some(
    file => file.kind === 'limitUsedUp' && followsPack(file, packKey)
  );
  const projectBindings: OnBindingFile[] = [];
  if (hasLimitUsedUp) {
    const registered = await readRegisteredBindings(deps.triggersDirectory(), []);
    const projectByCwd = new Map<string, Promise<string | null>>();
    for (const candidate of registered.bindings) {
      const cwd = candidate.binding.launch.cwd;
      const resolved = projectByCwd.get(cwd) ?? deps.projectKeyOf(cwd);
      projectByCwd.set(cwd, resolved);
      if ((await resolved) === project) projectBindings.push(candidate);
    }
  }
  const drawn = read.bindings.flatMap(file => {
    if (!followsPack(file, packKey)) return [];
    const arrow = arrowOf(file, projectBindings, packKey);
    return arrow === undefined ? [] : [{ file, ...arrow }];
  });
  if (drawn.length === 0) return { arrows: [], unread };
  // The file store has no items, so a binding with `on` can never start anything there.
  if ((await loadStoreSelection()) === 'files')
    throw new FileStoreUnsupportedError(
      `Run-ended and asks-settled triggers (${drawn.map(({ file }) => file.file).join(', ')})`
    );
  const installed: InstalledArrow[] = [];
  for (const { file, from, linked, readsRole } of drawn) {
    const launchWorkflow = file.binding.launch.workflowName;
    if (!touches(from.stage) && !touches(launchWorkflow)) continue;
    const entry = {
      file: file.file,
      sourceInstanceId: file.sourceInstanceId,
      resource: file.binding.resource,
      capacity: file.binding.capacity ?? null,
      from,
      launchWorkflow,
      linked,
    };
    const place = await rulePlace(file, project, deps);
    if (place === 'elsewhere') continue;
    if (place !== 'here') {
      installed.push({ ...entry, startsStep: true, problems: place.map(({ problem }) => problem) });
      continue;
    }
    // The binding check: a binding with a problem refuses its own starts.
    const { refusals, startsStep } = await onBindingCheck(file, deps);
    const problems = refusals.map(({ problem }) => problem);
    installed.push({ ...entry, startsStep: !readsRole || startsStep, problems });
  }
  return { arrows: installed, unread };
}

/**
 * The values the project sets, or null when its settings file does not read; that error is
 * among the settings file's problems. A setting naming a missing file still shows its value.
 */
async function projectValues(
  settings: PackSettingsSource,
  pack: Parameters<typeof readProjectPackSettings>[1]
): Promise<Record<string, string> | null> {
  try {
    return await readProjectPackSettings(settings, pack);
  } catch (error) {
    if (error instanceof PackSettingsError) return null;
    throw error;
  }
}

/** A pack's settings as declared by `pack`, with the project's `values` when known, and their file. */
function settingsView(
  pack: { key: string } & Partial<WorkflowPack>,
  values: Readonly<Record<string, string>> | null,
  problems: string[]
): Pick<PackGraph, 'settings' | 'settingsFile'> {
  return {
    settings: Object.entries(pack.settings ?? {}).map(([name, spec]) => ({
      name,
      description: spec.description ?? null,
      type: spec.type,
      default: spec.default ?? null,
      value: values?.[name] ?? null,
    })),
    settingsFile: { path: packSettingsFile(pack), read: values !== null, problems },
  };
}

/** The settings of `stages`, one pack's workflows, as `settings` and `files` hold them. */
async function settingsOf(
  stages: readonly ResolvedWorkflow[],
  packKey: string,
  { settings, files }: Pick<RunPackSettingsView, 'settings' | 'files'>
): Promise<Pick<PackGraph, 'settings' | 'settingsFile'>> {
  // Every workflow of a pack carries its declaration, and the nearest scope's wins. With no
  // workflow of the pack loaded, its published identity is unknown: name the key.
  const pack = stages[0]?.pack;
  // A missing `file` setting is checked through the inputs of each workflow that reads it.
  const problems = await Promise.all(
    stages.map(stage => validateProjectPackSettings(settings, files, stage))
  );
  const values = pack === undefined ? {} : await projectValues(settings, pack);
  return settingsView(pack ?? { key: packKey }, values, [...new Set(problems.flat())]);
}

/**
 * The pack's declared settings with the values its next run would use, and its settings
 * file. A stage that runs in place reads the checkout; the others read the base branch with
 * the checkout's uncommitted files on top (`withRunPackSettings`). When that base cannot be
 * read, or has no such pack yet, no value is shown and the file's problems say why.
 */
async function packSettings(
  cwd: string,
  packKey: string,
  workflows: readonly WorkflowWithSource[],
  source: string | undefined,
  deps: GraphDeps
): Promise<Pick<PackGraph, 'settings' | 'settingsFile'>> {
  const inWorktree = (entries: readonly WorkflowWithSource[]): ResolvedWorkflow[] =>
    packStages(entries, packKey)
      .map(entry => entry.workflow)
      .filter(stage => stage.worktree?.enabled !== false);
  const stages = packStages(workflows, packKey).map(entry => entry.workflow);
  const pack = stages[0]?.pack;
  if (pack?.settings === undefined || inWorktree(workflows).length === 0)
    return settingsOf(stages, packKey, { settings: { root: cwd }, files: { root: cwd } });
  const read = await withRunPackSettings(cwd, source, deps, async view => {
    const own = inWorktree(view.discovered.workflows);
    if (own.length > 0) return settingsOf(own, packKey, view);
    return settingsView(pack, null, [
      `the base branch has no workflow of pack '${packKey}' that loads and runs in a worktree, so no run can start it there yet`,
    ]);
  });
  return 'value' in read ? read.value : settingsView(pack, null, [read.refused]);
}

/** A path no project is registered at yet is a project of its own, as `trigger check` counts it. */
async function projectKey(cwd: string, deps: GraphDeps): Promise<string> {
  return (await deps.projectKeyOf(cwd)) ?? cwd;
}

/** The workflows in reach of the checkout `cwd`, or of an explicit `workflowSource`, and their roots. */
async function discoverFor(
  cwd: string,
  workflowSource: string | undefined,
  deps: GraphDeps
): Promise<{ roots: LiveWorkflowSourceRoots; discovered: WorkflowLoadResult }> {
  const discover =
    deps.discover ?? ((root: string) => discoverWorkflowsWithConfig(root, deps.loadConfig));
  if (workflowSource === undefined)
    return {
      roots: liveSourceRoots(cwd, DEFAULT_WORKFLOW_SOURCE_CONFIG),
      discovered: await discover(cwd),
    };
  const roots = await explicitSourceRoots(workflowSource, deps.loadConfig);
  // `deps.discover` takes no roots, so it cannot read a pack folder as a run copies it.
  const discovered =
    roots.packCopy === undefined
      ? await discover(workflowSource)
      : await discoverWorkflowsWithConfig(workflowSource, deps.loadConfig, roots);
  return { roots, discovered };
}

export async function readPackGraph(
  cwd: string,
  packKey: string,
  deps: GraphDeps,
  options: { workflowSource?: string } = {}
): Promise<PackGraph> {
  // The arrows and the rules are mostly the same files: each base is read once for both.
  deps = withOneDefinitionsRead(deps);
  const source = options.workflowSource ?? cwd;
  const { roots, discovered } = await discoverFor(cwd, options.workflowSource, deps);
  const looseFiles = await looseFilesOfPack(roots, packKey);
  const workflows = packWorkflows(discovered, packKey, source, looseFiles);
  const stages = workflows.map(entry => entry.workflow);
  const declared = nearestPackBindings(workflows);
  const own = packWorkflowIdentities(
    stages.map(stage => stage.name),
    declared
  );
  const touches = (name: string): boolean => own.has(name);
  const copies = await packCopies(discovered, roots, packKey);
  const project = await projectKey(cwd, deps);
  const on = await readOnBindings(deps.triggersDirectory());
  const { arrows: installed, unread } = await installedArrows(on, project, packKey, touches, deps);
  const graph = buildPackGraph({
    packKey,
    stages,
    declared,
    installed,
    workflows: [...discovered.workflows, ...(discovered.support ?? [])].map(e => e.workflow),
    discoveryErrors: discovered.errors,
  });
  // The nearest copy's document, as the nearest copy's bindings are the pack's.
  const dir = copies.loaded[0]?.dir ?? null;
  const read = dir === null ? null : await loadPackDocument(dir);
  const views = dir === null ? null : await loadPackMetricViews(dir);
  // A stale group entry drops only itself; the problems say which, and which stage is in none.
  const inFlow = graph.stages.filter(stage => stage.inFlow).map(stage => stage.workflow);
  const checked = read === null ? { groups: [], problems: [] } : checkGroups(read.groups, inFlow);
  return {
    ...graph,
    ...copies,
    document:
      read === null || read.document === null
        ? null
        : {
            path: read.document,
            problems: [
              ...read.problems,
              ...checked.problems,
              ...ungroupedStages(read.groups, inFlow),
              ...exitProblem(read.exit, inFlow),
              ...read.warnings,
            ],
            text: read.text,
            ...(read.words === undefined ? {} : { words: read.words }),
            ...(read.exit === undefined || exitProblem(read.exit, inFlow).length > 0
              ? {}
              : { exit: read.exit }),
          },
    metricViews: views === null ? null : { names: {}, cards: [], problem: null, ...views },
    groups: checked.groups,
    ...(await packSettings(cwd, packKey, workflows, options.workflowSource, deps)),
    capacity: packCapacity(installed),
    unreadTriggerFiles: unread,
    ...(await readPackRules(on, project, packKey, touches, deps)),
  };
}
