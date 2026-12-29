/**
 * CLI commands for `archon validate workflows` and `archon validate commands`.
 *
 * Thin layer over @archon/workflows validator: discovers, validates, formats output.
 */

import { providerRegistry } from '@archon/providers';
import { discoverWorkflowsWithConfig } from '@archon/workflows/workflow-discovery';
import {
  liveSourceRoots,
  PACK_SETTINGS_DIR,
  workflowSourceConfigFrom,
} from '@archon/workflows/workflow-source';
import { suggestWorkflowNames } from '@archon/workflows/router';
import {
  workflowLoadErrorName,
  type WorkflowLoadError,
  type WorkflowWithSource,
} from '@archon/workflows/schemas/workflow';
import { buildPackGraph, declaredStops, nearestPackBindings } from '@archon/workflows/pack-graph';
import {
  misnamedPackSettingsFiles,
  PACK_DECLARATION_PATH,
  packSettingsFile,
  PackSettingsError,
  readProjectPackSettings,
  type PackSettingsSource,
} from '@archon/workflows/pack-settings';
import { writeStdout } from '../utils/stdout';
import {
  validateWorkflowResources,
  validateProjectPackSettings,
  validateCommand,
  validateScript,
  discoverAvailableCommands,
  discoverAvailableScripts,
  makeWorkflowResult,
} from '@archon/workflows/validator';
import type {
  ValidationIssue,
  WorkflowValidationResult,
  ValidationConfig,
  ScriptValidationResult,
  CommandValidationResult,
} from '@archon/workflows/validator';
import { loadConfig } from '@archon/core';
import {
  type BindingDefinitionsDeps,
  type RunPackSettingsView,
  withRunPackSettings,
} from '@archon/core/workflows/definition-source';
import { packWakeInputProblems } from '@archon/core/workflows/declared-inputs';
import { workflowValidationConfig } from '@archon/workflows/validation-config';
import type { PluginDiscovery } from '@archon/forge/discovery';
import type { WorkflowPack } from '@archon/workflows/schemas/pack-settings';
import { discoverInstalledForgePlugins } from './forge';
import {
  checkGroups,
  exitProblem,
  loadPackDocument,
  ungroupedStages,
} from '@archon/workflows/pack-document';
import {
  replacedStillPresent,
  replacedTwice,
  unlabelled,
} from '@archon/workflows/pack-graph-words';
import { displayDeclarationIssues, withDisplayIssues } from './validate-display';
import { packBindingResults } from './validate-pack-bindings';
import {
  PLUGIN_MANIFEST_FILE,
  unknownManifestKeys,
  workflowPackManifestSchema,
} from '@archon/plugin-manifest';
import { access, readFile, stat } from 'node:fs/promises';
import { join } from 'node:path';
import type { PlainExit } from '../utils/exit-codes';

// =============================================================================
// Output formatting
// =============================================================================

function formatIssue(issue: ValidationIssue, indent = '    '): string {
  const prefix = issue.level === 'error' ? 'ERROR' : 'WARNING';
  const nodeStr = issue.nodeId ? ` Node '${issue.nodeId}':` : '';
  let line = `${indent}${prefix} [${issue.field}]${nodeStr} ${issue.message}`;
  if (issue.hint) {
    line += `\n${indent}  ${issue.hint}`;
  }
  return line;
}

function formatValidationResult(displayName: string, issues: ValidationIssue[]): string {
  const hasErrors = issues.some(i => i.level === 'error');
  const hasWarnings = issues.some(i => i.level === 'warning');
  const statusLabel = hasErrors ? 'ERRORS' : hasWarnings ? 'WARNINGS' : 'ok';

  let output = `  ${displayName.padEnd(40, ' ')} ${statusLabel}`;
  for (const issue of issues) {
    output += '\n' + formatIssue(issue);
  }
  return output;
}

/** A load error is shown with its file, so the reader knows which file to fix. */
function formatWorkflowResult(result: WorkflowValidationResult): string {
  const displayName = result.filename
    ? `${result.workflowName} (${result.filename})`
    : result.workflowName;
  return formatValidationResult(displayName, result.issues);
}

// =============================================================================
// Workflow validation command
// =============================================================================

/**
 * Validate all workflows or a specific workflow.
 * Returns exit code: 0 = all valid, 1 = errors found.
 *
 * `pluginRoot` is the directory whose `archon-plugin.json` is checked: the directory
 * the operator ran from, before `cwd` was resolved to the project root, so a plugin in
 * a repository subdirectory is checked too.
 *
 * `source` is an explicit `--workflow-source`. It is read live, as a fresh
 * `workflow try --source` discovers it: workflows, commands, scripts, the manifest
 * and the source's command settings come from the source; config, `.archon/.env` names,
 * MCP configs, skills and pack settings come from the project at `cwd`. Only the source's
 * own workflows are reported: a bundled, global or installed one stays available to resolve
 * against, but must not pass in the source's place.
 */
export async function validateWorkflowsCommand(
  cwd: string,
  name?: string,
  json?: boolean,
  forgeTrustedEnv: NodeJS.ProcessEnv = process.env,
  pluginRoot: string = cwd,
  source?: string,
  userAiPrefs?: ValidationConfig['userAiPrefs'],
  /** The registered project at a path, whose base branch a run reads its pack settings from. */
  projectOf: BindingDefinitionsDeps['projectOf'] = async () => null
): Promise<PlainExit> {
  const { results, workflowEntries } = await collectWorkflowResults(
    cwd,
    source,
    userAiPrefs,
    forgeTrustedEnv
  );
  if (source !== undefined && results.length === 0) {
    const message = `Error: no workflows found in --workflow-source ${source}`;
    if (json) await writeStdout(`${JSON.stringify({ error: message, source })}\n`);
    else console.error(message);
    return 1;
  }

  let filteredResults = results;
  if (name) {
    filteredResults = results.filter(r => r.workflowName === name);

    if (filteredResults.length === 0) {
      await reportMissingWorkflow(name, results, json, source);
      return 1;
    }
  }
  // A pack's bindings, the manifest, the pack document and the settings a run would use are not
  // workflows, so the name filter does not apply to them.
  filteredResults.push(
    ...(await runSettingsResults(cwd, source, projectOf, workflowEntries)),
    ...(await packBindingResults(
      source ?? cwd,
      source === undefined ? pluginRoot : undefined,
      workflowEntries
    )),
    ...(await manifestResults(source ?? pluginRoot)),
    ...(await packDocumentResults(source ?? pluginRoot, workflowEntries))
  );
  filteredResults = withDisplayIssues(
    filteredResults,
    await packDisplayIssues(source ?? pluginRoot, workflowEntries),
    name
  );

  filteredResults.sort((a, b) => {
    const aErrors = a.issues.filter(i => i.level === 'error').length;
    const bErrors = b.issues.filter(i => i.level === 'error').length;
    if (aErrors !== bErrors) return bErrors - aErrors;
    return a.workflowName.localeCompare(b.workflowName);
  });

  const totalErrors = filteredResults.filter(r => !r.valid).length;
  await writeWorkflowResults(cwd, source, filteredResults, totalErrors, json);

  return totalErrors > 0 ? 1 : 0;
}

/**
 * The validation config, the workflows to report and the load errors. Each directory's config
 * is read once, and a malformed one fails here with the loader's error, as a run would.
 *
 * Under an explicit source this is the split a fresh run makes (`prepareWorkflowSource`): the
 * project is discovery's cwd and supplies the config, the source supplies the roots and its own
 * source settings, and only the source's own workflows are reported. Other scopes stay in
 * discovery so source workflows still resolve against them.
 */
async function discoverForValidation(
  cwd: string,
  source: string | undefined,
  userAiPrefs: ValidationConfig['userAiPrefs']
): Promise<{
  config: ValidationConfig;
  workflowEntries: readonly WorkflowWithSource[];
  loadErrors: readonly WorkflowLoadError[];
}> {
  const projectConfig = await loadConfig(cwd);
  // The source's own settings decide its commands and roots, as a fresh `workflow try --source` run does.
  const settings = workflowSourceConfigFrom(
    source === undefined ? projectConfig : await loadConfig(source)
  );
  const config = workflowValidationConfig(projectConfig, {
    loadDefaultCommands: settings.load_default_commands,
    commandFolder: settings.command_folder,
    userAiPrefs,
  });
  // Discovery reads the config already loaded, so it is not read again.
  const loaded = async () => projectConfig;
  if (source === undefined) {
    const { workflows, errors } = await discoverWorkflowsWithConfig(cwd, loaded);
    return { config, workflowEntries: workflows, loadErrors: errors };
  }
  const { workflows, errors } = await discoverWorkflowsWithConfig(
    cwd,
    loaded,
    liveSourceRoots(source, settings)
  );
  return {
    config,
    workflowEntries: workflows.filter(e => e.source === 'project'),
    loadErrors: errors,
  };
}

async function collectWorkflowResults(
  cwd: string,
  workflowSource: string | undefined,
  userAiPrefs: ValidationConfig['userAiPrefs'],
  forgeTrustedEnv: NodeJS.ProcessEnv
): Promise<{
  results: WorkflowValidationResult[];
  workflowEntries: readonly WorkflowWithSource[];
}> {
  const { config, workflowEntries, loadErrors } = await discoverForValidation(
    cwd,
    workflowSource,
    userAiPrefs
  );

  const results: WorkflowValidationResult[] = [];
  // Discovered once, and only when some pack declares forge needs: it starts each plugin.
  let forgePlugins: Promise<PluginDiscovery | Error> | undefined;

  for (const loadError of loadErrors) {
    const located = (loadError.problems ?? []).flatMap(({ nodeId, field, message }) =>
      field === undefined ? [] : [{ level: 'error' as const, nodeId, field, message }]
    );
    const issues: ValidationIssue[] =
      located.length > 0
        ? located
        : [{ level: 'error', field: loadError.errorType, message: loadError.error }];
    results.push(makeWorkflowResult(workflowLoadErrorName(loadError), issues, loadError.filename));
  }

  const stops = stopIssues(workflowEntries);
  const wakeInputs = wakeInputIssues(workflowEntries);
  for (const { workflow, source, parseWarnings } of workflowEntries) {
    const issues = await validateWorkflowResources(workflow, cwd, providerRegistry, {
      ...config,
      // Undefined without a source: the validator then reads commands and scripts from cwd.
      sourceRoot: workflowSource,
      workflowSource: source,
    });

    issues.push(...(await packSettingsIssues(cwd, workflow)));

    if (workflow.pack?.forge !== undefined) {
      forgePlugins ??= discoverInstalledForgePlugins(forgeTrustedEnv).catch((error: unknown) =>
        error instanceof Error ? error : new Error(String(error))
      );
      issues.push(...packForgeIssues(workflow.pack, await forgePlugins));
    }

    if (parseWarnings && parseWarnings.length > 0) {
      for (const warning of parseWarnings) {
        issues.push({ level: 'warning', field: 'parse_warning', message: warning });
      }
    }

    issues.push(...(stops.get(workflow.name) ?? []), ...(wakeInputs.get(workflow.name) ?? []));
    results.push(makeWorkflowResult(workflow.name, issues));
  }

  return { results, workflowEntries };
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

/**
 * Each input a pack's wake binding reads, as `{ input }`, that its `wake.workflow` does not
 * declare, by that workflow's name: the run that left the wait has no such input, so the
 * read maps nothing on every start. An error, as `archon pack bindings` refuses it. A
 * `wake.workflow` the pack's manifest does not list is `packBindingResults`'.
 */
function wakeInputIssues(entries: readonly WorkflowWithSource[]): Map<string, ValidationIssue[]> {
  const issues = new Map<string, ValidationIssue[]>();
  for (const workflows of packGroups(entries).values()) {
    const stages = workflows.map(entry => entry.workflow);
    for (const [id, binding] of Object.entries(nearestPackBindings(workflows) ?? {})) {
      const found = packWakeInputProblems(binding, stages);
      if (found === undefined) continue;
      for (const problem of found.problems)
        issues.set(found.waiting, [
          ...(issues.get(found.waiting) ?? []),
          {
            level: 'error',
            field: 'pack_bindings',
            message: `binding '${id}' in ${PACK_DECLARATION_PATH}: ${problem}`,
            hint: 'Declare the input in the waiting workflow, or map it from somewhere else; a wake start reads the inputs of the run that left the wait.',
          },
        ]);
    }
  }
  return issues;
}

/** What a run leaves, named in the singular, for a stop that holds only without it. */
const LEFT = { asks: 'ask', waits: 'wait' } as const;

/**
 * Each outcome of a step workflow that stops its item when only the bindings its pack
 * declares start stages, by workflow name: a pack's stages read together with the pack's
 * declarations, a workflow outside a pack on its own, which no declaration starts anything
 * from. A warning: a deliberate stop is legal, and the attention queue lists the item when
 * it happens.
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
          hint: 'List it in returns.ends when it finishes the item, bind a step on it (a stage that observes its item does not move it on), or declare observes: true when the workflow is not a step of its item. A stop is listed in `archon workflow attention`.',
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
  packDir: string,
  entries: readonly WorkflowWithSource[]
): Promise<Map<string, ValidationIssue[]>> {
  const byStage = displayDeclarationIssues(entries);
  try {
    await access(join(packDir, PLUGIN_MANIFEST_FILE));
  } catch {
    return byStage;
  }
  let graph: ReturnType<typeof buildPackGraph> | undefined;
  try {
    ({ graph } = await packStages(packDir, entries));
  } catch {
    // A manifest that does not read is reported by `manifestResults`.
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
 * The plugin root's own manifest. Keys this Archon ignores are warnings: readers strip
 * them so a newer Archon can add a field, and the author still sees a typo. A declared
 * skill folder without a `SKILL.md` is an error, because install refuses it. Schema
 * failures are discovery load errors and are not repeated here. A binding to a workflow
 * the manifest does not list is `packBindingResults`'.
 */
async function manifestResults(cwd: string): Promise<WorkflowValidationResult[]> {
  let raw: unknown;
  try {
    raw = JSON.parse(await readFile(join(cwd, PLUGIN_MANIFEST_FILE), 'utf-8'));
  } catch {
    // No manifest is the common case. An unreadable or invalid pack manifest is already a
    // load error from discovery, and another kind's manifest is not this command's subject.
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
    const skillFile = join(cwd, skill.path, 'SKILL.md');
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
 * Run start's checks of the pack's settings as this checkout has them, and a warning when
 * they sit under another key. This is how a branch's proposed settings are checked before
 * they land; what a run uses until then is `runSettingsResults`'.
 */
async function packSettingsIssues(
  cwd: string,
  workflow: WorkflowWithSource['workflow']
): Promise<ValidationIssue[]> {
  const issues: ValidationIssue[] = (
    await validateProjectPackSettings({ root: cwd }, { root: cwd }, workflow)
  ).map(message => ({ level: 'error', field: 'pack_settings', message }));
  const misnamed = workflow.pack && (await misnamedPackSettingsFiles({ root: cwd }, workflow.pack));
  if (!misnamed) return issues;
  return [...issues, { level: 'warning', field: 'pack_settings', message: misnamed.message }];
}

/**
 * The settings a run in a worktree would use, one result per pack whose run's side has a
 * problem or differs from this checkout: a run reads them from the base branch, not from the
 * branch checked out here. Warnings, so a branch that repairs a broken settings file passes.
 * Nothing is fetched when no workflow that gets a worktree declares settings.
 */
async function runSettingsResults(
  cwd: string,
  source: string | undefined,
  projectOf: BindingDefinitionsDeps['projectOf'],
  entries: readonly WorkflowWithSource[]
): Promise<WorkflowValidationResult[]> {
  const packs = [...packGroups(entries).values()].flatMap(workflows => {
    const stages = workflows
      .map(entry => entry.workflow)
      .filter(({ pack, worktree }) => pack?.settings !== undefined && worktree?.enabled !== false);
    const pack = stages[0]?.pack;
    return pack === undefined ? [] : [{ pack, names: new Set(stages.map(stage => stage.name)) }];
  });
  if (packs.length === 0) return [];
  const result = (name: string, messages: readonly string[]): WorkflowValidationResult[] =>
    messages.length === 0
      ? []
      : [
          makeWorkflowResult(
            name,
            messages.map(message => ({ level: 'warning', field: 'pack_settings', message }))
          ),
        ];
  const read = await withRunPackSettings(cwd, source, { loadConfig, projectOf }, async view => {
    // A run that reads this checkout is already checked by `packSettingsIssues`.
    if (view.settings.origin === undefined) return [];
    const results: WorkflowValidationResult[] = [];
    for (const { pack, names } of packs)
      results.push(
        ...result(packSettingsFile(pack), await runSettingsWarnings(cwd, view, pack, names))
      );
    return results;
  });
  return 'value' in read
    ? read.value
    : result(PACK_SETTINGS_DIR, [`the settings a run would use cannot be read: ${read.refused}`]);
}

/** What `pack`'s settings on the run's side get wrong, and which values differ from `cwd`'s. */
async function runSettingsWarnings(
  cwd: string,
  view: RunPackSettingsView,
  pack: WorkflowPack,
  names: ReadonlySet<string>
): Promise<string[]> {
  const stages = view.discovered.workflows
    .map(entry => entry.workflow)
    .filter(stage => stage.pack?.key === pack.key && names.has(stage.name));
  const runPack = stages[0]?.pack;
  // A pack the base does not have yet: no run in a worktree can start it.
  if (runPack === undefined) return [];
  const problems = await Promise.all(
    stages.map(stage => validateProjectPackSettings(view.settings, view.files, stage))
  );
  const messages = [...new Set(problems.flat())];
  const here = await readableSettings({ root: cwd }, pack);
  const used = await readableSettings(view.settings, runPack);
  if (here === undefined || used === undefined) return messages;
  const differing = [...new Set([...Object.keys(here), ...Object.keys(used)])]
    .filter(name => here[name] !== used[name])
    .sort();
  if (differing.length === 0) return messages;
  const file = packSettingsFile(runPack);
  return [
    ...messages,
    `a run in a worktree uses ${file} ${view.settings.origin?.(file) ?? ''}, which sets ` +
      `${differing.map(name => `'${name}'`).join(', ')} differently from this checkout`,
  ];
}

/** A settings file's values, or undefined when it does not read, which is reported already. */
async function readableSettings(
  settings: PackSettingsSource,
  pack: WorkflowPack
): Promise<Record<string, string> | undefined> {
  try {
    return await readProjectPackSettings(settings, pack);
  } catch (error) {
    if (error instanceof PackSettingsError) return undefined;
    throw error;
  }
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

async function reportMissingWorkflow(
  name: string,
  results: WorkflowValidationResult[],
  json: boolean | undefined,
  source: string | undefined
): Promise<void> {
  const allNames = results.map(r => r.workflowName);
  const similar = suggestWorkflowNames(
    name,
    allNames.map(name => ({ name }))
  );
  if (json) {
    await writeStdout(
      `${JSON.stringify({
        error: `Workflow '${name}' not found${source === undefined ? '' : ` in --workflow-source ${source}`}`,
        suggestions: similar,
        available: allNames,
      })}\n`
    );
  } else {
    console.error(
      `Workflow '${name}' not found${source === undefined ? '' : ` in --workflow-source ${source}`}.`
    );
    if (similar.length > 0) {
      console.error(`Did you mean: ${similar.map(s => `'${s}'`).join(', ')}?`);
    }
    console.error(`Available workflows: ${allNames.join(', ')}`);
  }
}

async function writeWorkflowResults(
  cwd: string,
  source: string | undefined,
  results: WorkflowValidationResult[],
  totalErrors: number,
  json: boolean | undefined
): Promise<void> {
  const totalWarnings = results.filter(r => r.issues.some(i => i.level === 'warning')).length;

  if (json) {
    await writeStdout(
      `${JSON.stringify({
        ...(source === undefined ? {} : { source }),
        results,
        summary: {
          total: results.length,
          valid: results.length - totalErrors,
          errors: totalErrors,
          warnings: totalWarnings,
        },
      })}\n`
    );
  } else {
    console.log(
      source === undefined
        ? `\nValidating workflows in ${cwd}\n`
        : `\nValidating workflows from --workflow-source ${source} (project ${cwd})\n`
    );
    for (const result of results) {
      console.log(formatWorkflowResult(result));
    }
    console.log(
      `\nResults: ${results.length - totalErrors} valid, ${totalErrors} with errors${totalWarnings > 0 ? `, ${totalWarnings} with warnings` : ''}`
    );
  }
}

// =============================================================================
// Command and script validation command
// =============================================================================

function formatScriptResult(result: ScriptValidationResult): string {
  return formatValidationResult(`[script] ${result.scriptName}`, result.issues);
}

/**
 * Validate one named command, or all commands and the scripts in .archon/scripts/.
 * Returns exit code: 0 = all valid, 1 = errors found.
 */
export async function validateCommandsCommand(
  cwd: string,
  name?: string,
  jsonOutput?: boolean
): Promise<PlainExit> {
  const config = workflowValidationConfig(await loadConfig(cwd));

  if (name) {
    const result = await validateCommand(name, cwd, config);
    if (jsonOutput) await writeStdout(`${JSON.stringify(result)}\n`);
    else printCommandResult(result, '\n  ');
    return result.valid ? 0 : 1;
  }

  const allCommands = await discoverAvailableCommands(cwd, config);
  const commandResults = await Promise.all(
    allCommands.map(cmd => validateCommand(cmd, cwd, config))
  );

  const allScripts = await discoverAvailableScripts(cwd);
  const host = { cwd, envVars: config.env };
  const scriptResults = await Promise.all(allScripts.map(s => validateScript(s.name, cwd, host)));

  const totalCommandErrors = commandResults.filter(r => !r.valid).length;
  const totalScriptErrors = scriptResults.filter(r => !r.valid).length;
  const totalErrors = totalCommandErrors + totalScriptErrors;

  await writeCommandResults(cwd, commandResults, scriptResults, totalErrors, jsonOutput);

  return totalErrors > 0 ? 1 : 0;
}

function printCommandResult(result: CommandValidationResult, prefix = '  '): void {
  const statusLabel = result.valid ? 'ok' : 'ERRORS';
  console.log(`${prefix}${result.commandName.padEnd(40, ' ')} ${statusLabel}`);
  for (const issue of result.issues) {
    console.log(formatIssue(issue));
  }
}

async function writeCommandResults(
  cwd: string,
  commandResults: CommandValidationResult[],
  scriptResults: ScriptValidationResult[],
  totalErrors: number,
  jsonOutput: boolean | undefined
): Promise<void> {
  if (jsonOutput) {
    await writeStdout(
      `${JSON.stringify({
        results: commandResults,
        scripts: scriptResults,
        summary: {
          total: commandResults.length + scriptResults.length,
          valid: commandResults.length + scriptResults.length - totalErrors,
          errors: totalErrors,
        },
      })}\n`
    );
  } else {
    if (commandResults.length === 0 && scriptResults.length === 0) {
      console.log('\nNo commands or scripts found.');
      return;
    }

    console.log(`\nValidating commands and scripts in ${cwd}\n`);
    for (const result of commandResults) {
      printCommandResult(result);
    }
    for (const result of scriptResults) {
      console.log(formatScriptResult(result));
    }
    console.log(
      `\nResults: ${commandResults.length + scriptResults.length - totalErrors} valid, ${totalErrors} with errors`
    );
  }
}
