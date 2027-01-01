/** The pack settings a run would start with, and where the files they name are looked for. */
import { isAbsolute } from 'node:path';
import { execFileAsync, GitFailure } from '@archon/git';
import type { PackSettingsSource, SettingFiles } from '@archon/workflows/pack-settings';
import type { RunPackSettings } from '@archon/workflows/schemas/run-definitions';
import type { WorkflowLoadResult } from '@archon/workflows/schemas/workflow';
import {
  explicitSourceRoots,
  frozenPackSettingsSource,
  type FrozenPackSettings,
} from '@archon/workflows/workflow-source';
import { insideGit } from './checkout-definitions';
import {
  type BindingDefinitionsDeps,
  bindingDefinitionsPlan,
  DefinitionSourceError,
  withBasePackSettings,
  withLayeredDefinitions,
} from './definition-source';

/**
 * Where a start checks the files its settings name, before its worktree exists: the launch
 * checkout, then the base commit the settings came from, since the worktree is cut there and
 * the checkout may not have pulled it. git answers with its exit code; a git that did not run
 * throws.
 */
export function worktreeSettingFiles(
  checkout: string,
  { commit }: Pick<RunPackSettings, 'commit'>
): SettingFiles {
  const alsoHas = async (path: string): Promise<boolean> => {
    if (isAbsolute(path)) return false;
    const args = ['-C', checkout, 'cat-file', '-t', `${commit}:./${path}`];
    try {
      return (await execFileAsync('git', args, { timeout: 60_000 })).stdout.trim() === 'blob';
    } catch (error) {
      if (error instanceof GitFailure && typeof error.code === 'number') return false;
      throw error;
    }
  };
  return { root: checkout, alsoHas };
}

/** What a run in a worktree would start with: its workflows, and where its settings are read. */
export interface RunPackSettingsView {
  discovered: WorkflowLoadResult;
  settings: PackSettingsSource;
  files: SettingFiles;
}

/**
 * The pack settings a worktree run started from `cwd` would use, for the reads that report
 * them (`pack graph`, `validate`), with the workflows it would find: from the same base,
 * since a pack declares its settings there, or from the explicit `source` as a run copies it
 * (`explicitSourceRoots`). A folder project, or a directory in no repository, is read as it is.
 * A base that cannot be composed comes back as `refused`, with no fallback to the checkout.
 */
export async function withRunPackSettings<T>(
  cwd: string,
  source: string | undefined,
  deps: Pick<BindingDefinitionsDeps, 'loadConfig' | 'projectOf'>,
  use: (view: RunPackSettingsView) => Promise<T>
): Promise<{ value: T } | { refused: string }> {
  // Loaded here: commands that read no definition reach this module through a start's checks.
  const { discoverWorkflowsWithConfig } = await import('@archon/workflows/workflow-discovery');
  const discover = async (root: string): Promise<WorkflowLoadResult> =>
    discoverWorkflowsWithConfig(
      root,
      deps.loadConfig,
      root === source ? await explicitSourceRoots(root, deps.loadConfig) : undefined
    );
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
      files: worktreeSettingFiles(cwd, frozen.record),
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
