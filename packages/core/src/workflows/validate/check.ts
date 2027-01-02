/**
 * The one check of a project's workflows: what is wrong with them, and which of them a call
 * reports. `archon validate workflows` and the `workflowValidate` operation are its two callers,
 * and each only says where to look and prints or returns what comes back. It starts no run and
 * changes no file of the project. It may start the install's forge plugins to ask what they
 * serve, and fetch the base branch a pack's settings would be read from.
 */
import { readFile, stat } from 'node:fs/promises';
import { join } from 'node:path';
import type { PluginDiscovery } from '@archon/forge/discovery';
import {
  PLUGIN_MANIFEST_FILE,
  unknownManifestKeys,
  workflowPackManifestSchema,
} from '@archon/plugin-manifest';
import { providerRegistry } from '@archon/providers';
import {
  checkGroups,
  exitProblem,
  loadPackDocument,
  ungroupedStages,
} from '@archon/workflows/pack-document';
import { buildPackGraph, declaredStops, nearestPackBindings } from '@archon/workflows/pack-graph';
import {
  replacedStillPresent,
  replacedTwice,
  unlabelled,
} from '@archon/workflows/pack-graph-words';
import { suggestWorkflowNames } from '@archon/workflows/router';
import type { WorkflowPack } from '@archon/workflows/schemas/pack-settings';
import type { WorkflowCheckReport } from '@archon/workflows/schemas/validation-result';
import {
  workflowLoadErrorName,
  workflowSourceSchema,
  type WorkflowLoadError,
  type WorkflowLoadResult,
  type WorkflowSource,
  type WorkflowWithSource,
} from '@archon/workflows/schemas/workflow';
import { workflowValidationConfig } from '@archon/workflows/validation-config';
import {
  childSettingsIssues,
  makeWorkflowResult,
  validateWorkflowResources,
  workflowTargetIssues,
  type ValidationConfig,
  type ValidationIssue,
  type WorkflowValidationResult,
} from '@archon/workflows/validator';
import { discoverWorkflowsWithConfig } from '@archon/workflows/workflow-discovery';
import {
  explicitSourceRoots,
  liveSourceRoots,
  workflowSourceConfigFrom,
} from '@archon/workflows/workflow-source';
import { readCheckedVersion } from '../checkout-definitions';
import { displayDeclarationIssues, withDisplayIssues } from './display';
import { includeIssues } from './include';
import {
  bindingInputIssues,
  loosePackFileResults,
  loosePacks,
  nearestManifestDir,
  packBindingResults,
  type LoosePack,
} from './pack-bindings';
import {
  packSettingsIssues,
  packSettingsResults,
  type RunSettingsDeps,
  uncheckedPackSettings,
} from './pack-settings';

/** Where a check reads, as absolute paths. */
export interface CheckTarget {
  /** The project's checkout, read as it is. */
  cwd: string;
  /**
   * Where the search for the `archon-plugin.json` to check starts, upwards to `cwd`
   * (`nearestManifestDir`): `cwd`, or a folder in it. An explicit source is searched instead.
   */
  pluginRoot: string;
  /**
   * An explicit source, read live, as a fresh `workflow try --source` discovers it: workflows,
   * commands, scripts, the manifest and the source's command settings come from the source, and
   * a pack folder's workflows and scripts only from the files a run copies (`explicitSourceRoots`);
   * config, `.archon/.env` names, MCP configs, skills and pack settings come from `cwd`. Only the
   * source's own workflows are reported: a bundled, global or installed one stays available to
   * resolve against, but must not pass in the source's place.
   */
  source?: string;
  /**
   * `cwd` is in no project. What a project supplies, such as a pack's settings or a command of
   * its own, is then reported as not checked, never as an error.
   */
  outsideProject?: boolean;
}

/** What one check reports: a workflow, every one (`all`), or with neither the author's own. */
export interface CheckRequest {
  name?: string;
  all?: boolean;
}

/** What a check reads of the install. */
export interface CheckDeps extends RunSettingsDeps {
  /** The asking user's stored AI preferences, or why they could not be read. */
  userAiPrefs: ValidationConfig['userAiPrefs'];
  /** The install's forge plugins. Called at most once, when a reported pack declares forge needs. */
  discoverForgePlugins: () => Promise<PluginDiscovery>;
}

/**
 * The scopes a call reports, for workflows and load errors alike. Without a name, those whose
 * files are the author's: a fault in a bundled or installed workflow is not theirs to fix, and
 * must not fail their project. Under an explicit source, only the source's own.
 */
function reportedSources(
  source: string | undefined,
  { name, all }: CheckRequest
): readonly WorkflowSource[] {
  if (source !== undefined) return ['project'];
  return name || all ? workflowSourceSchema.options : ['project', 'global'];
}

/**
 * What a check answers: its report, or that there is nothing to report. That is a name none of
 * the `available` workflows has, or an explicit source that holds none at all. `unloaded` says
 * of each workflow file that explains it why discovery does not load it and where it belongs: the
 * files of that name, or all of them when nothing is available.
 */
export type WorkflowCheck =
  | { kind: 'checked'; report: WorkflowCheckReport }
  | { kind: 'nothing'; suggestions: string[]; available: string[]; unloaded: string[] };

/**
 * Check one workflow by name, or without a name the project's and the Archon home's own
 * (`reportedSources`); `all` adds the bundled and installed ones. Results with the most errors
 * come first.
 */
export async function checkWorkflows(
  target: CheckTarget,
  request: CheckRequest,
  deps: CheckDeps
): Promise<WorkflowCheck> {
  const { cwd, pluginRoot, source, outsideProject = false } = target;
  const discovery = await discoverForValidation(target, request, deps);
  const selected = selectReported(discovery, request.name);
  const loose = await loosePacks(source ?? cwd, source === undefined);
  if ((request.name || source !== undefined) && reportsNothing(selected))
    return nothingToReport(request.name, discovery, loose);
  const { workflowEntries, unreported } = discovery;
  const manifestDir = await nearestManifestDir(source ?? pluginRoot, source ?? cwd);
  let results = await collectWorkflowResults(
    { cwd, outsideProject },
    selected,
    deps.discoverForgePlugins
  );
  // A pack's bindings and layout, the manifest, the pack document and the settings a run would
  // use are not workflows, so the name filter does not apply to them.
  const carried = new Set(results.flatMap(({ issues }) => issues.map(issue => issue.message)));
  results.push(
    ...(outsideProject
      ? []
      : await packSettingsResults(
          cwd,
          source,
          deps,
          packGroups(workflowEntries),
          unreported.workflows,
          carried
        )),
    ...(await packBindingResults(source ?? cwd, manifestDir, workflowEntries, selected.loadErrors)),
    ...loosePackFileResults(loose),
    ...(manifestDir === undefined
      ? []
      : [
          ...(await manifestResults(manifestDir)),
          ...(await packDocumentResults(manifestDir, workflowEntries)),
        ])
  );
  results = withDisplayIssues(results, await packDisplayIssues(manifestDir, workflowEntries));

  results.sort((a, b) => {
    const aErrors = a.issues.filter(i => i.level === 'error').length;
    const bErrors = b.issues.filter(i => i.level === 'error').length;
    if (aErrors !== bErrors) return bErrors - aErrors;
    return a.workflowName.localeCompare(b.workflowName);
  });

  const errors = results.filter(result => !result.valid).length;
  const warnings = results.filter(result => result.issues.some(i => i.level === 'warning')).length;
  return {
    kind: 'checked',
    report: {
      checked: await readCheckedVersion(source ?? cwd),
      results,
      summary: {
        total: results.length,
        valid: results.length - errors,
        errors,
        warnings,
        unchecked: unreported.workflows.length + unreported.loadErrors,
      },
    },
  };
}

/** What discovery found, split by what the call reports (`reportedSources`). */
interface ValidationDiscovery {
  config: ValidationConfig;
  /**
   * All that discovery found, of every scope, whatever the call reports: what a `workflow:`
   * target can resolve to, and why one did not load.
   */
  catalog: WorkflowLoadResult;
  /** What the checks of a whole pack read: every scope, or only an explicit source's own. */
  workflowEntries: readonly WorkflowWithSource[];
  reported: readonly WorkflowWithSource[];
  /** The reported load errors: of a reported scope, or of none that can be told. */
  loadErrors: readonly WorkflowLoadError[];
  /** Left out of a call that names nothing. Empty under an explicit source, which owns its scope. */
  unreported: { workflows: readonly WorkflowWithSource[]; loadErrors: number };
}

const reportsNothing = ({ reported, loadErrors }: ValidationDiscovery): boolean =>
  reported.length === 0 && loadErrors.length === 0;

/** `discovery`, reporting only the workflow `name` names. */
function selectReported(
  discovery: ValidationDiscovery,
  name: string | undefined
): ValidationDiscovery {
  if (!name) return discovery;
  return {
    ...discovery,
    reported: discovery.reported.filter(({ workflow }) => workflow.name === name),
    loadErrors: discovery.loadErrors.filter(error => workflowLoadErrorName(error) === name),
  };
}

/**
 * The workflows a check may report, those whose name comes close to `name`, and the files of
 * `loose` that would have been found had discovery loaded them.
 */
function nothingToReport(
  name = '',
  { reported, loadErrors }: ValidationDiscovery,
  loose: readonly LoosePack[]
): Extract<WorkflowCheck, { kind: 'nothing' }> {
  const available = [
    ...loadErrors.map(workflowLoadErrorName),
    ...reported.map(({ workflow }) => workflow.name),
  ];
  const suggestions = suggestWorkflowNames(
    name,
    available.map(name => ({ name }))
  );
  const unloaded = loose
    .flatMap(({ files }) => files)
    .filter(
      ({ unloadedName }) =>
        unloadedName !== undefined && (available.length === 0 || unloadedName === name)
    )
    .map(({ message, hint }) => `${message} ${hint}`);
  return { kind: 'nothing', suggestions, available, unloaded };
}

/**
 * The validation config and the workflows, split by what is reported. Each directory's config
 * is read once, and a malformed one fails here with the loader's error, as a run would.
 *
 * Under an explicit source this is the split a fresh run makes (`prepareWorkflowSource`): the
 * project is discovery's cwd and supplies the config, the source supplies the roots and its own
 * source settings. Other scopes stay in discovery so source workflows still resolve against
 * them.
 */
async function discoverForValidation(
  { cwd, source }: CheckTarget,
  request: CheckRequest,
  { loadConfig, userAiPrefs }: CheckDeps
): Promise<ValidationDiscovery> {
  const projectConfig = await loadConfig(cwd);
  // The source's own settings decide its commands and roots, as a fresh `workflow try --source` run does.
  const sourceRoots =
    source === undefined
      ? liveSourceRoots(cwd, workflowSourceConfigFrom(projectConfig))
      : await explicitSourceRoots(source, loadConfig);
  const config = workflowValidationConfig(projectConfig, sourceRoots, userAiPrefs);
  const catalog = await discoverWorkflowsWithConfig(cwd, loadConfig, sourceRoots);
  const { workflows, errors } = catalog;
  const sources = reportedSources(source, request);
  const isReported = (scope: WorkflowSource | undefined): boolean =>
    scope === undefined || sources.includes(scope);
  const reported = workflows.filter(entry => isReported(entry.source));
  const loadErrors = errors.filter(error => isReported(error.source));
  return {
    config,
    catalog,
    workflowEntries: source === undefined ? workflows : reported,
    reported,
    loadErrors,
    unreported:
      source === undefined
        ? {
            workflows: workflows.filter(entry => !isReported(entry.source)),
            loadErrors: errors.length - loadErrors.length,
          }
        : { workflows: [], loadErrors: 0 },
  };
}

function loadErrorResult(loadError: WorkflowLoadError): WorkflowValidationResult {
  const located = (loadError.problems ?? []).flatMap(({ nodeId, field, message }) =>
    field === undefined ? [] : [{ level: 'error' as const, nodeId, field, message }]
  );
  const issues: ValidationIssue[] =
    located.length > 0
      ? located
      : [{ level: 'error', field: loadError.errorType, message: loadError.error }];
  return makeWorkflowResult(workflowLoadErrorName(loadError), issues, loadError.filename);
}

/** One result per reported load error and workflow of `discovery`. */
async function collectWorkflowResults(
  { cwd, outsideProject }: { cwd: string; outsideProject: boolean },
  { config, catalog, workflowEntries, reported, loadErrors }: ValidationDiscovery,
  discoverForgePlugins: CheckDeps['discoverForgePlugins']
): Promise<WorkflowValidationResult[]> {
  const results = loadErrors.map(loadErrorResult);
  // Discovered once, and only when some pack declares forge needs: it starts each plugin.
  let forgePlugins: Promise<PluginDiscovery | Error> | undefined;

  const stops = stopIssues(workflowEntries);
  const bindingInputs = bindingInputIssues(packGroups(workflowEntries).values());
  const workflows = catalog.workflows.map(entry => entry.workflow);
  const targets = workflowTargetIssues(workflows, catalog.errors);
  for (const entry of reported) {
    const { workflow, source, parseWarnings } = entry;
    const issues = await validateWorkflowResources(workflow, cwd, providerRegistry, {
      ...config,
      workflowSource: source,
      outsideProject,
    });

    if (outsideProject) issues.push(...(await uncheckedPackSettings(cwd, workflow)));
    else
      issues.push(
        ...(await packSettingsIssues(cwd, workflow)),
        ...(await childSettingsIssues(workflow, workflows, cwd))
      );

    if (workflow.pack?.forge !== undefined) {
      forgePlugins ??= discoverForgePlugins().catch((error: unknown) =>
        error instanceof Error ? error : new Error(String(error))
      );
      issues.push(...packForgeIssues(workflow.pack, await forgePlugins));
    }

    if (parseWarnings && parseWarnings.length > 0) {
      for (const warning of parseWarnings) {
        issues.push({ level: 'warning', field: 'parse_warning', message: warning });
      }
    }

    issues.push(...includeIssues(entry));
    for (const found of [targets, stops, bindingInputs])
      issues.push(...(found.get(workflow.name) ?? []));
    results.push(makeWorkflowResult(workflow.name, issues));
  }

  return results;
}

/** The workflows by pack key; a workflow outside a pack is a group of its own. */
function packGroups(entries: readonly WorkflowWithSource[]): Map<string, WorkflowWithSource[]> {
  const groups = new Map<string, WorkflowWithSource[]>();
  for (const entry of entries) {
    const key = entry.workflow.pack?.key ?? `\0${entry.workflow.name}`;
    groups.set(key, [...(groups.get(key) ?? []), entry]);
  }
  return groups;
}

/** What a run leaves, named in the singular, for a stop that holds only without it. */
const LEFT = { asks: 'ask', waits: 'wait' } as const;

/**
 * Each outcome that stops its item, of a step workflow a binding its pack declares starts,
 * when only those bindings start stages, by workflow name (`declaredStops`). A warning, and none
 * for a stop the author stated in `returns.stops`: a deliberate stop is legal, and the attention
 * queue lists the item when it happens.
 */
function stopIssues(entries: readonly WorkflowWithSource[]): Map<string, ValidationIssue[]> {
  const issues = new Map<string, ValidationIssue[]>();
  for (const [key, workflows] of packGroups(entries)) {
    const stages = workflows.map(entry => entry.workflow);
    for (const { stage, outcome, unless } of declaredStops(
      key,
      stages,
      nearestPackBindings(workflows)
    ))
      issues.set(stage, [
        ...(issues.get(stage) ?? []),
        {
          level: 'warning',
          field: 'stops',
          message:
            unless.length === 0
              ? `outcome '${outcome}' starts no step on the item, leaves no ask or wait and ends nothing: a run that ends with it stops its item`
              : `outcome '${outcome}' starts no step on the item and ends nothing: a run that ends with it and leaves no ${unless.map(part => LEFT[part]).join(' or ')} stops its item`,
          hint: 'List it in returns.ends when it finishes the item, bind a step on it (a stage that observes its item does not move it on), declare observes: true when the workflow is not a step of its item, or list it in returns.stops when the stop is intended. A stop is listed in `archon workflow attention`.',
        },
      ]);
  }
  return issues;
}

/**
 * The stages a group of the pack at `packDir` may hold, and the ones it must: with the
 * bindings the pack declares, its in-flow stages, read as `archon pack graph` reads them
 * before anything is installed (declared arrows mark a stage in flow on their own). A pack
 * that declares no bindings has no flow, so a group may hold any workflow of the pack and no
 * stage must be in one. A source pack is keyed by its manifest's `name`; a plugin root whose
 * pack discovery did not reach is checked against every workflow discovered.
 */
async function packStages(
  packDir: string,
  entries: readonly WorkflowWithSource[]
): Promise<{ allowed: string[]; required: string[]; graph?: ReturnType<typeof buildPackGraph> }> {
  const manifest = workflowPackManifestSchema.safeParse(
    JSON.parse(await readFile(join(packDir, PLUGIN_MANIFEST_FILE), 'utf-8'))
  );
  const key = manifest.success ? manifest.data.name : undefined;
  const own = entries.filter(entry => entry.workflow.pack?.key === key);
  const declared = nearestPackBindings(own);
  if (own.length === 0 || declared === undefined) {
    // A document names a stage as its pack authored it, as an installed catalog's name need not.
    const names = (own.length === 0 ? entries : own).map(
      ({ workflow }) => workflow.pack?.workflow ?? workflow.name
    );
    return { allowed: names, required: [] };
  }
  const graph = buildPackGraph({
    packKey: key ?? '',
    stages: own.map(entry => entry.workflow),
    declared,
    installed: [],
    workflows: entries.map(entry => entry.workflow),
    discoveryErrors: [],
  });
  const inFlow = graph.stages.filter(stage => stage.inFlow).map(stage => stage.workflow);
  return { allowed: inFlow, required: inFlow, graph };
}

/**
 * What is wrong with the pack's document (the manifest's `document`, else its
 * `how-it-works.md`): errors when it is missing or does not read, when a group names a stage
 * that is not in the pack's flow or that another group holds, when an in-flow stage is in
 * no group, and when `exit` names a stage not in the flow (`pack-document.ts`, the checks
 * `archon pack graph` makes). A frontmatter key this
 * Archon does not read is a warning, as an unknown manifest key is.
 */
async function packDocumentResults(
  packDir: string,
  entries: readonly WorkflowWithSource[]
): Promise<WorkflowValidationResult[]> {
  const read = await loadPackDocument(packDir);
  if (read.document === null) return [];
  const hint = read.fallback
    ? `Fix ${read.document}, or name the pack's document in the manifest's \`document\`.`
    : `Fix ${read.document} or the manifest's document path.`;
  const stages = await packStages(packDir, entries);
  const errors = [
    ...read.problems,
    ...checkGroups(read.groups, stages.allowed).problems,
    ...ungroupedStages(read.groups, stages.required),
    ...exitProblem(read.exit, stages.allowed),
  ];
  const issues = [
    ...errors.map(
      (message): ValidationIssue => ({
        level: 'error',
        field: 'pack_document',
        message,
        hint,
      })
    ),
    ...read.warnings.map(
      (message): ValidationIssue => ({
        level: 'warning',
        field: 'pack_document',
        message,
        hint: `Remove the key from ${read.document}, or check its spelling: a key a newer Archon reads is ignored by this one.`,
      })
    ),
  ];
  return issues.length > 0
    ? [makeWorkflowResult(PLUGIN_MANIFEST_FILE, issues, PLUGIN_MANIFEST_FILE)]
    : [];
}

/**
 * What the pack's in-flow stages leave a reader without words for, as warnings (a reader shows
 * the id instead), and a `display.replaces` naming a stage the pack still has or a retired
 * workflow named twice, as errors (`pack-graph-words.ts`), by the stage's workflow name. A
 * mark's `means` and a `results` pointer are checked per workflow
 * (`displayDeclarationIssues`). Beyond those, a folder with no pack manifest, or a pack with
 * no flow, has nothing to check.
 */
async function packDisplayIssues(
  packDir: string | undefined,
  entries: readonly WorkflowWithSource[]
): Promise<Map<string, ValidationIssue[]>> {
  const byStage = displayDeclarationIssues(entries);
  if (packDir === undefined) return byStage;
  let graph: ReturnType<typeof buildPackGraph> | undefined;
  try {
    ({ graph } = await packStages(packDir, entries));
  } catch {
    // A manifest that does not read is reported by discovery or `packBindingResults`.
    return byStage;
  }
  if (graph === undefined) return byStage;
  const add = (stage: string, issue: ValidationIssue): void => {
    byStage.set(stage, [...(byStage.get(stage) ?? []), issue]);
  };
  for (const { stage, message, hint } of unlabelled(graph))
    add(stage, { level: 'warning', field: 'display', message, hint });
  for (const { stage, message, hint } of [...replacedStillPresent(graph), ...replacedTwice(graph)])
    add(stage, { level: 'error', field: 'display', message, hint });
  return byStage;
}

/**
 * The manifest in `manifestDir` itself. Keys this Archon ignores are warnings: readers strip
 * them so a newer Archon can add a field, and the author still sees a typo. A declared
 * skill folder without a `SKILL.md` is an error, because install refuses it. A manifest that
 * does not read or is invalid is reported by discovery or `packBindingResults`, not here. A
 * binding to a workflow the manifest does not list is `packBindingResults`' too.
 */
async function manifestResults(manifestDir: string): Promise<WorkflowValidationResult[]> {
  let raw: unknown;
  try {
    raw = JSON.parse(await readFile(join(manifestDir, PLUGIN_MANIFEST_FILE), 'utf-8'));
  } catch {
    // Reported by discovery or `packBindingResults`.
    return [];
  }
  const issues = unknownManifestKeys(raw).map(
    (key): ValidationIssue => ({
      level: 'warning',
      field: 'manifest_unknown_key',
      message: `unknown key '${key}' is ignored`,
      hint: 'Check the spelling. A key a newer Archon reads is ignored by this one.',
    })
  );
  const pack = workflowPackManifestSchema.safeParse(raw);
  const skill = pack.success ? pack.data.skill : undefined;
  if (skill) {
    const skillFile = join(manifestDir, skill.path, 'SKILL.md');
    const present = await stat(skillFile).then(
      info => info.isFile(),
      () => false
    );
    if (!present) {
      issues.push({
        level: 'error',
        field: 'manifest_skill',
        message: `skill "${skill.name}" names ${skill.path}, which has no SKILL.md`,
        hint: 'archon plugin add refuses this pack until the folder holds a SKILL.md.',
      });
    }
  }
  return issues.length > 0
    ? [makeWorkflowResult(PLUGIN_MANIFEST_FILE, issues, PLUGIN_MANIFEST_FILE)]
    : [];
}

/**
 * A declared forge capability no installed plugin advertises. A warning, not an error:
 * which plugins an install has is a fact about the install, not a defect in the pack.
 */
function packForgeIssues(
  pack: WorkflowPack,
  discovery: PluginDiscovery | Error
): ValidationIssue[] {
  if (discovery instanceof Error) {
    return [
      {
        level: 'warning',
        field: 'pack_forge',
        message: `could not discover forge plugins to check pack '${pack.key}': ${discovery.message}`,
      },
    ];
  }
  const installed = discovery.plugins.map(p => `${p.metadata.name} ${p.metadata.version}`);
  const unknown = (pack.forge?.operations ?? []).filter(
    operation => !discovery.plugins.some(p => p.metadata.capabilities.includes(operation))
  );
  return [
    ...unknown.map(
      (operation): ValidationIssue => ({
        level: 'warning',
        field: 'pack_forge',
        message: `pack '${pack.key}' needs forge operation '${operation}', which no installed forge plugin advertises (installed: ${installed.length > 0 ? installed.join(', ') : 'none'})`,
        hint: 'A run of this pack is refused at start until a plugin serves it. Update a plugin `archon plugin list` shows a receipt for with `archon plugin update <id>` (or the repair command the list prints), replace one Archon did not install, update Archon for one it runs from its source checkout, or install one with `archon plugin add <owner/repo[/path][@tag]>`.',
      })
    ),
    ...discovery.unavailable.map(
      (error): ValidationIssue => ({
        level: 'warning',
        field: 'pack_forge',
        message: `forge plugin unavailable: ${error.message}`,
      })
    ),
  ];
}
