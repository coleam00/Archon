/**
 * Adding, updating and removing a plugin, whole: under the lock that keeps two changes apart,
 * with the install counted. The CLI and the operator operations both go through here.
 */
import type { PluginEnvironment } from './common';
import { installPlugin } from './install';
import { withPluginMutationLock } from './mutation-lock';
import { removePlugin } from './remove';
import { parsePluginRef } from './source';
import { reportInstalled } from './telemetry';

export type PluginChange = 'add' | 'update' | 'remove';

/** Changes the plugin `input` names; returns what was done, a line each. */
export async function changePlugin(
  change: PluginChange,
  input: string,
  env: PluginEnvironment
): Promise<string[]> {
  const ref = parsePluginRef(input);
  if (change === 'remove') {
    if (ref.tag) throw new Error(`remove takes a plugin id without @tag: ${ref.id}`);
    return withPluginMutationLock(env.pluginsDir, () => removePlugin(ref, env));
  }
  const { kind, report } = await withPluginMutationLock(env.pluginsDir, () =>
    installPlugin(ref, change === 'update' ? 'update' : 'install', env)
  );
  reportInstalled({ pluginId: ref.id, kind, action: change }, env);
  return report;
}
