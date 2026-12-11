/**
 * The stage graph of one pack as this install has it (`buildPackGraph`), read for the
 * project at `cwd`: the pack's workflows discovered from there (or from `workflowSource`,
 * as a binding's `launch.discoveryCwd` discovers them), which copy of the pack that was
 * and the other copies in reach (`packCopies`), its declared bindings, and the
 * run-ended and asks-settled trigger files whose binding launches in that project, each
 * checked as `trigger check` checks it, and the files that do not read beside them. The
 * CLI's `archon pack graph` and
 * `GET /api/packs/{pack}/graph` both read it here.
 */
import { loadStoreSelection } from '../config/store-selection';
import { FileStoreUnsupportedError } from '@archon/workflows/file-store';
import { existsSync } from 'node:fs';
import { relative } from 'node:path';
import {
  PackSettingsError,
  projectPackSettingsPath,
  readProjectPackSettings,
  validateProjectPackSettings,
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
  packWorkflowIdentities,
  packWorkflows,
  type InstalledArrow,
  type PackGraph,
} from '@archon/workflows/pack-graph';
import type { WorkflowLoadResult } from '@archon/workflows/schemas/workflow';
import type { TriggerFileReport } from '@archon/workflows/schemas/run-metadata';
import { discoverWorkflowsWithConfig } from '@archon/workflows/workflow-discovery';
import { liveSourceRoots } from '@archon/workflows/workflow-source';
import { asksSettledBindingCheck } from './asks-settled';
import { type BindingDefinitionsDeps, withOneDefinitionsRead } from './definition-source';
import {
  bindingProjectKey,
  readOnBindings,
  type OnBinding,
  type RunEndedStartsDependencies,
} from './run-ended';
import { runEndedBindingCheck } from './run-ended-checks';
import type { RunFailedBinding } from './trigger-files';
import type { IResourceStartStore } from '@archon/workflows/resource-start-store';

type GraphDeps = BindingDefinitionsDeps &
  Pick<RunEndedStartsDependencies, 'triggersDirectory' | 'projectKeyOf'> & {
    /**
     * The slots of the resources named, as admission reads them. A reader without it reports
     * no limit and nothing held.
     */
    listResourceSlots?: IResourceStartStore['listResourceSlots'];
    /**
     * Live discovery from a root. A server passes `createDiscoveryCache`'s, which keeps the
     * result while the files discovery reads are unchanged; without it every read discovers.
     */
    discover?: (root: string) => Promise<WorkflowLoadResult>;
  };

/** Each resource the registered arrows start work on, with its stages, limit and slots held. */
async function packCapacity(
  installed: readonly InstalledArrow[],
  deps: GraphDeps
): Promise<PackGraph['capacity']> {
  const resources = [...new Set(installed.map(arrow => arrow.resource))];
  const slots = new Map(
    resources.length === 0
      ? []
      : ((await deps.listResourceSlots?.({ resources })) ?? []).map(slot => [slot.resource, slot])
  );
  return resources.map(resource => {
    const arrows = installed.filter(arrow => arrow.resource === resource);
    const slot = slots.get(resource);
    return {
      resource,
      stages: [...new Set(arrows.map(arrow => arrow.launchWorkflow))],
      declared: arrows.find(arrow => arrow.capacity !== null)?.capacity ?? null,
      limit: slot?.limit ?? null,
      limitSource: slot?.source ?? null,
      held: slot?.holders.length ?? 0,
    };
  });
}

/** The link a run-ended file starts its stage over, or null for a same-item start. */
function installedLink(file: Exclude<OnBinding, RunFailedBinding>): InstalledArrow['linked'] {
  return 'runEnded' in file ? graphLink(file.runEnded.linked, file.runEnded.inputs) : null;
}

/** Where an installed file's arrow starts, as the file spells it. */

function installedFrom(file: Exclude<OnBinding, RunFailedBinding>): InstalledArrow['from'] {
  return 'runEnded' in file
    ? { stage: file.runEnded.workflowName, outcome: file.runEnded.outcome }
    : {
        stage: file.asksSettled.workflowName,
        settled: file.asksSettled.settled,
        ...(file.asksSettled.option === undefined ? {} : { option: file.asksSettled.option }),
      };
}

/**
 * The run-ended and asks-settled files that touch the pack and launch in the project of `cwd`, each with what keeps the engine from starting it. `touches` says whether a workflow name is one of
 * the pack's: a stage, or a name its declared bindings use, so a file about a stage that
 * failed to load still shows. `unread` are the files that do not read and may touch the pack:
 * they name one of its workflows loosely, or none a reader can tell.
 */
async function installedArrows(
  cwd: string,
  touches: (workflowName: string) => boolean,
  deps: GraphDeps
): Promise<{ arrows: InstalledArrow[]; unread: TriggerFileReport[] }> {
  deps = withOneDefinitionsRead(deps);
  const read = await readOnBindings(deps.triggersDirectory());
  const unread = read.unread
    .filter(
      file => file.loose.on?.workflowName === undefined || touches(file.loose.on.workflowName)
    )
    .map(({ file, reason, fix }) => ({ file, reason, fix }));
  // A run-failed file is the deployment's reaction to a failure, which no pack declares, so it
  // draws no arrow; `trigger check` lists it.
  const files = read.bindings.filter(
    (file): file is Exclude<OnBinding, RunFailedBinding> => !('runFailed' in file)
  );
  if (files.length === 0) return { arrows: [], unread };
  // The file store has no items, so a binding with `on` can never start anything there.
  if ((await loadStoreSelection()) === 'files')
    throw new FileStoreUnsupportedError(
      `Run-ended and asks-settled triggers (${files.map(entry => entry.file).join(', ')})`
    );
  // A path no project is registered at yet is a project of its own, as `trigger check`
  // counts it.
  const project = (await deps.projectKeyOf(cwd)) ?? cwd;
  const installed: InstalledArrow[] = [];
  for (const file of files) {
    const launchWorkflow = file.binding.launch.workflowName;
    const from = installedFrom(file);
    if (!touches(from.stage) && !touches(launchWorkflow)) continue;
    const entry = {
      file: file.file,
      sourceInstanceId: file.sourceInstanceId,
      resource: file.binding.resource,
      capacity: file.binding.capacity ?? null,
      from,
      launchWorkflow,
      linked: installedLink(file),
    };
    // A start from a missing checkout is in no project, so the end of a run never starts
    // it (`launchProjectKey`). Which project it was meant for cannot be known, so a file
    // about this pack is shown with the problem `trigger check` gives it, not hidden.
    if (!existsSync(file.binding.launch.cwd)) {
      installed.push({
        ...entry,
        startsStep: true,
        problems: [
          `binding.launch.cwd '${file.binding.launch.cwd}' does not exist, so this binding never starts; fix the path or remove the file`,
        ],
      });
      continue;
    }
    const launches = (await bindingProjectKey(file, deps)) ?? file.binding.launch.cwd;
    if (launches !== project) continue;
    // The binding check: a binding with a problem refuses its own starts. An asks arrow
    // starts on answers, so the role of what it starts is never read.
    const reading =
      'runEnded' in file
        ? await runEndedBindingCheck(file, deps)
        : { problems: await asksSettledBindingCheck(file, deps), startsStep: true };
    installed.push({ ...entry, ...reading });
  }
  return { arrows: installed, unread };
}

/**
 * The values the project sets, or none when its settings file does not read; that error is
 * among the settings file's problems. A setting naming a missing file still shows its value.
 */
async function projectValues(
  cwd: string,
  pack: Parameters<typeof readProjectPackSettings>[1]
): Promise<Record<string, string>> {
  try {
    return await readProjectPackSettings(cwd, pack);
  } catch (error) {
    if (error instanceof PackSettingsError) return {};
    throw error;
  }
}

/** The pack's declared settings with the project's values, and its settings file. */
async function packSettings(
  cwd: string,
  packKey: string,
  workflows: ReturnType<typeof packWorkflows>
): Promise<Pick<PackGraph, 'settings' | 'settingsFile'>> {
  // Every workflow of a pack carries its declaration, and the nearest scope's wins.
  const own = workflows.filter(entry => entry.workflow.pack?.key === packKey);
  const pack = own[0]?.workflow.pack;
  // A missing `file` setting is checked through the inputs of each workflow that reads it.
  const problems = [
    ...new Set(
      (await Promise.all(own.map(entry => validateProjectPackSettings(cwd, entry.workflow)))).flat()
    ),
  ];
  const values = pack === undefined ? {} : await projectValues(cwd, pack);
  return {
    settings: Object.entries(pack?.settings ?? {}).map(([name, spec]) => ({
      name,
      description: spec.description ?? null,
      type: spec.type,
      default: spec.default ?? null,
      value: values[name] ?? null,
    })),
    settingsFile: {
      // With no workflow of the pack loaded, its published identity is unknown: name the key.
      path: relative(cwd, projectPackSettingsPath(cwd, pack ?? { key: packKey })),
      problems,
    },
  };
}

export async function readPackGraph(
  cwd: string,
  packKey: string,
  deps: GraphDeps,
  options: { workflowSource?: string } = {}
): Promise<PackGraph> {
  const source = options.workflowSource ?? cwd;
  const discovered = await (deps.discover?.(source) ??
    discoverWorkflowsWithConfig(source, deps.loadConfig, deps.providers));
  const workflows = packWorkflows(discovered, packKey, source);
  const stages = workflows.map(entry => entry.workflow);
  const declared = nearestPackBindings(workflows);
  const own = packWorkflowIdentities(
    stages.map(stage => stage.name),
    declared
  );
  const touches = (name: string): boolean => own.has(name);
  const copies = await packCopies(discovered, liveSourceRoots(source), packKey);
  const { arrows: installed, unread } = await installedArrows(cwd, touches, deps);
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
    ...(await packSettings(cwd, packKey, workflows)),
    capacity: await packCapacity(installed, deps),
    unreadTriggerFiles: unread,
  };
}
