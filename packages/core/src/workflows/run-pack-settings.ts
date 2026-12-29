/** The pack settings a run would start with, for the commands that report them. */
import type { PackSettingsSource, SettingFiles } from '@archon/workflows/pack-settings';
import type { WorkflowLoadResult } from '@archon/workflows/schemas/workflow';
import { discoverWorkflowsWithConfig } from '@archon/workflows/workflow-discovery';
import {
  frozenPackSettingsSource,
  type FrozenPackSettings,
} from '@archon/workflows/workflow-source';
import {
  type BindingDefinitionsDeps,
  bindingDefinitionsPlan,
  committedFile,
  DefinitionSourceError,
  insideGit,
  withBasePackSettings,
  withLayeredDefinitions,
} from './definition-source';

/** What a run in a worktree would start with: its workflows, and where its settings are read. */
export interface RunPackSettingsView {
  discovered: WorkflowLoadResult;
  settings: PackSettingsSource;
  files: SettingFiles;
}

/**
 * The pack settings a worktree run started from `cwd` would use, for the reads that report
 * them (`pack graph`, `validate`), with the workflows it would find: from the same base,
 * since a pack declares its settings there, or from the explicit `source` as it is. A folder
 * project, or a directory in no repository, is read as it is. A base that cannot be composed
 * comes back as `refused`, with no fallback to the checkout.
 */
export async function withRunPackSettings<T>(
  cwd: string,
  source: string | undefined,
  deps: Pick<BindingDefinitionsDeps, 'loadConfig' | 'projectOf'>,
  use: (view: RunPackSettingsView) => Promise<T>
): Promise<{ value: T } | { refused: string }> {
  const discover = (root: string): Promise<WorkflowLoadResult> =>
    discoverWorkflowsWithConfig(root, deps.loadConfig);
  const project = await deps.projectOf(cwd);
  const plan =
    project !== null || (await insideGit(cwd))
      ? bindingDefinitionsPlan({ isolation: { kind: 'default' } }, cwd, project, undefined)
      : undefined;
  if (plan?.kind !== 'base') {
    const discovered = await discover(source ?? cwd);
    return { value: await use({ discovered, settings: { root: cwd }, files: { root: cwd } }) };
  }
  const view = async (root: string, frozen: FrozenPackSettings): Promise<{ value: T }> => ({
    value: await use({
      discovered: await discover(root),
      settings: frozenPackSettingsSource(frozen),
      files: { root: cwd, alsoHas: committedFile(cwd, frozen.record.commit) },
    }),
  });
  try {
    return await (source === undefined
      ? withLayeredDefinitions(plan.input, ({ root, packSettings }) => view(root, packSettings))
      : withBasePackSettings(plan.input, packSettings => view(source, packSettings)));
  } catch (error) {
    if (error instanceof DefinitionSourceError) return { refused: error.message };
    throw error;
  }
}
