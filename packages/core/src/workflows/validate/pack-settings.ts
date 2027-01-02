/** `archon validate workflows`: a project's pack settings, in this checkout and as a run reads them. */
import { access } from 'node:fs/promises';
import { join } from 'node:path';
import {
  misnamedPackSettingsFiles,
  packSettingsFile,
  PackSettingsError,
  type PackSettingsSource,
  readProjectPackSettings,
  validateProjectPackSettings,
} from '@archon/workflows/pack-settings';
import type { WorkflowPack } from '@archon/workflows/schemas/pack-settings';
import type { WorkflowWithSource } from '@archon/workflows/schemas/workflow';
import {
  makeWorkflowResult,
  type ValidationIssue,
  type WorkflowValidationResult,
} from '@archon/workflows/validator';
import { PACK_SETTINGS_DIR } from '@archon/workflows/workflow-source';
import type { BindingDefinitionsDeps } from '../definition-source';
import { type RunPackSettingsView, withRunPackSettings } from '../run-pack-settings';

/** What reading the settings a run would use needs: the config loader and the project at a path. */
export type RunSettingsDeps = Pick<BindingDefinitionsDeps, 'loadConfig' | 'projectOf'>;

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
 * In place of `packSettingsIssues` outside every project: that the pack's settings were not
 * checked, when a start here would be refused for them. Each project gives its own values.
 */
export async function uncheckedPackSettings(
  cwd: string,
  workflow: WorkflowWithSource['workflow']
): Promise<ValidationIssue[]> {
  const { pack } = workflow;
  if (pack === undefined) return [];
  const problems = await validateProjectPackSettings({ root: cwd }, { root: cwd }, workflow);
  if (problems.length === 0) return [];
  return [
    {
      level: 'info',
      field: 'pack_settings',
      message: `The settings of pack '${pack.key}' are not checked: each project gives its own in ${packSettingsFile(pack)}, and this check runs outside every project`,
    },
  ];
}

/**
 * One result per settings file: what the project's own file gets wrong for a pack whose
 * workflows are not reported (`unreported`), then what a run would read instead
 * (`runSettingsResults`). `carried` holds the messages reported workflows already give.
 */
export async function packSettingsResults(
  cwd: string,
  source: string | undefined,
  deps: RunSettingsDeps,
  groups: ReadonlyMap<string, readonly WorkflowWithSource[]>,
  unreported: readonly WorkflowWithSource[],
  carried: ReadonlySet<string>
): Promise<WorkflowValidationResult[]> {
  const byFile = await unreportedSettingsIssues(cwd, unreported, carried);
  for (const { workflowName, issues } of await runSettingsResults(cwd, source, deps, groups))
    byFile.set(workflowName, [...(byFile.get(workflowName) ?? []), ...issues]);
  return [...byFile].map(([file, issues]) => makeWorkflowResult(file, issues));
}

/**
 * `packSettingsIssues` of packs whose workflows are not reported, each message once, by
 * settings file. The file is the project's even when the pack is not. An error counts only
 * when the project holds the file: a pack's own default is not the project's fault.
 */
async function unreportedSettingsIssues(
  cwd: string,
  entries: readonly WorkflowWithSource[],
  carried: ReadonlySet<string>
): Promise<Map<string, ValidationIssue[]>> {
  const byFile = new Map<string, ValidationIssue[]>();
  const seen = new Set(carried);
  for (const { workflow } of entries) {
    if (workflow.pack === undefined) continue;
    const file = packSettingsFile(workflow.pack);
    const held = await access(join(cwd, file)).then(
      () => true,
      () => false
    );
    for (const issue of await packSettingsIssues(cwd, workflow)) {
      if ((issue.level === 'error' && !held) || seen.has(issue.message)) continue;
      seen.add(issue.message);
      byFile.set(file, [...(byFile.get(file) ?? []), issue]);
    }
  }
  return byFile;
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
  deps: RunSettingsDeps,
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
  const read = await withRunPackSettings(
    cwd,
    source,
    { loadConfig: deps.loadConfig, projectOf: deps.projectOf },
    async view => {
      // A run that reads this checkout is already checked by `packSettingsIssues`.
      if (view.settings.origin === undefined) return [];
      const results: WorkflowValidationResult[] = [];
      for (const { pack, names } of packs)
        results.push(
          ...result(packSettingsFile(pack), await runSettingsWarnings(cwd, view, pack, names))
        );
      return results;
    }
  );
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
