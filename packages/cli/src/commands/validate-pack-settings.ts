/** `archon validate workflows`: a project's pack settings, in this checkout and as a run reads them. */
import { loadConfig } from '@archon/core';
import type { BindingDefinitionsDeps } from '@archon/core/workflows/definition-source';
import {
  type RunPackSettingsView,
  withRunPackSettings,
} from '@archon/core/workflows/run-pack-settings';
import {
  misnamedPackSettingsFiles,
  PACK_DECLARATION_PATH,
  packSettingsFile,
  PackSettingsError,
  type PackSettingsSource,
  readProjectPackSettings,
  validateProjectPackSettings,
} from '@archon/workflows/pack-settings';
import { nearestPackBindings, packWorkflowName } from '@archon/workflows/pack-graph';
import { resolveWorkflowName } from '@archon/workflows/router';
import { suppliedSettingValue } from '@archon/workflows/utils/workflow-requirements';
import { callerSettingsRefusal } from '@archon/workflows/workflow-inputs';
import type { WorkflowPack } from '@archon/workflows/schemas/pack-settings';
import type { WorkflowWithSource } from '@archon/workflows/schemas/workflow';
import {
  makeWorkflowResult,
  type ValidationIssue,
  type WorkflowValidationResult,
  workflowStarts,
} from '@archon/workflows/validator';
import { PACK_SETTINGS_DIR } from '@archon/workflows/workflow-source';

/**
 * Run start's checks of the pack's settings as this checkout has them, and a warning when
 * they sit under another key. This is how a branch's proposed settings are checked before
 * they land; what a run uses until then is `runSettingsResults`'.
 */
export async function packSettingsIssues(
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
 * What the settings of a started workflow's pack would refuse its start for, on each
 * `workflow:` node of `entries` that makes the start, by the starting workflow's name.
 * `catalog` is every discovered workflow, as the run resolves the node's target; a target not
 * in it is not reported, because a run may write its child first.
 */
export async function childStartSettingsIssues(
  cwd: string,
  entries: readonly WorkflowWithSource[],
  catalog: readonly WorkflowWithSource[]
): Promise<Map<string, ValidationIssue[]>> {
  const workflows = catalog.map(entry => entry.workflow);
  const byWorkflow = new Map<string, ValidationIssue[]>();
  for (const { workflow } of entries) {
    const issues: ValidationIssue[] = [];
    for (const { nodeId, target, supplied } of workflowStarts(workflow)) {
      const child = resolveWorkflowName(target, workflows);
      if (child === undefined) continue;
      const refusal = callerSettingsRefusal(supplied, child, `workflow '${child.name}'`);
      const problems = await validateProjectPackSettings(
        { root: cwd },
        { root: cwd },
        child,
        supplied.filter(name => Object.hasOwn(child.inputs ?? {}, name))
      );
      for (const problem of [...(refusal ? [refusal.message] : []), ...problems])
        issues.push({
          level: 'error',
          nodeId,
          field: 'pack_settings',
          message: `starts '${child.name}', which would be refused: ${problem}`,
        });
    }
    byWorkflow.set(workflow.name, issues);
  }
  return byWorkflow;
}

/**
 * Each literal a pack's binding passes for a pack setting whose type refuses it, by the name of
 * the workflow the binding starts. That workflow is one of the pack's own, so a setting without
 * a value is already an error on it (`packSettingsIssues`).
 */
export function bindingSettingIssues(
  groups: ReadonlyMap<string, readonly WorkflowWithSource[]>
): Map<string, ValidationIssue[]> {
  const byWorkflow = new Map<string, ValidationIssue[]>();
  for (const entries of groups.values()) {
    const stages = entries.map(entry => entry.workflow);
    for (const [id, binding] of Object.entries(nearestPackBindings(entries) ?? {})) {
      const name = packWorkflowName(
        stages.map(stage => stage.name),
        binding.workflow
      );
      const started = stages.find(stage => stage.name === name);
      if (started === undefined) continue;
      const issues = Object.entries(binding.inputs).flatMap(([input, value]): ValidationIssue[] => {
        const checked =
          typeof value === 'string' ? suppliedSettingValue(started, input, value) : undefined;
        if (checked === undefined || 'value' in checked) return [];
        return [
          {
            level: 'error',
            field: 'pack_bindings',
            message: `binding '${id}' in ${PACK_DECLARATION_PATH}: pack setting '${input}' ${checked.error}`,
          },
        ];
      });
      byWorkflow.set(started.name, [...(byWorkflow.get(started.name) ?? []), ...issues]);
    }
  }
  return byWorkflow;
}

/**
 * The settings a run in a worktree would use, one result per pack whose run's side has a
 * problem or differs from this checkout: a run reads them from the base branch, not from the
 * branch checked out here. Warnings, so a branch that repairs a broken settings file passes.
 * Nothing is fetched when no workflow that gets a worktree declares settings.
 */
export async function runSettingsResults(
  cwd: string,
  source: string | undefined,
  projectOf: BindingDefinitionsDeps['projectOf'],
  groups: ReadonlyMap<string, readonly WorkflowWithSource[]>
): Promise<WorkflowValidationResult[]> {
  const packs = [...groups.values()].flatMap(workflows => {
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
