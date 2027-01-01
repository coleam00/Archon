/**
 * Adding, updating and removing a plugin, whole: under the lock that keeps two changes apart,
 * with the install counted. The CLI and the console both go through here.
 */
import type { PluginManifest } from '@archon/plugin-manifest';
import type { PluginEnvironment } from './common';
import { installPlugin } from './install';
import { withPluginMutationLock } from './mutation-lock';
import { removePlugin } from './remove';
import { parsePluginRef } from './source';
import { reportInstalled } from './telemetry';

export const PLUGIN_CHANGES = ['add', 'update', 'remove'] as const;
export type PluginChange = (typeof PLUGIN_CHANGES)[number];

export interface ChangedPlugin {
  /** What was done, a line each. */
  report: string[];
  /**
   * Whether a running server uses the change only once it restarts. It reads workflow packs as
   * they are, and loads every other kind once.
   */
  needsRestart: boolean;
}

/**
 * Changes the plugin `input` names, or throws why it did not. An add is from GitHub; adding a
 * pack from a folder is the CLI's (`addFolderPack`).
 */
export async function changePlugin(
  change: PluginChange,
  input: string,
  env: PluginEnvironment
): Promise<ChangedPlugin> {
  const ref = parsePluginRef(input);
  if (change === 'remove') {
    if (ref.tag) throw new Error(`remove takes a plugin id without @tag: ${ref.id}`);
    return changed(await withPluginMutationLock(env.pluginsDir, () => removePlugin(ref, env)));
  }
  const installed = await withPluginMutationLock(env.pluginsDir, () =>
    installPlugin(ref, change === 'update' ? 'update' : 'install', env)
  );
  const { kind, readAnonymously } = installed;
  reportInstalled({ pluginId: ref.id, kind, action: change, readAnonymously }, env);
  return changed(installed);
}

function changed({
  kind,
  report,
}: {
  kind: PluginManifest['kind'] | undefined;
  report: string[];
}): ChangedPlugin {
  return { report, needsRestart: kind !== 'workflow-pack' };
}
