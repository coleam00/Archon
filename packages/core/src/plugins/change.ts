/**
 * Adding, updating and removing a plugin, whole: under the lock that keeps two changes apart,
 * with the install counted. The CLI and the console both go through here.
 */
import { scanReceipts } from '@archon/plugin-manifest/store';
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

/** Changes the plugin `input` names, or throws why it did not. */
export async function changePlugin(
  change: PluginChange,
  input: string,
  env: PluginEnvironment
): Promise<ChangedPlugin> {
  const ref = parsePluginRef(input);
  if (change === 'remove') {
    if (ref.tag) throw new Error(`remove takes a plugin id without @tag: ${ref.id}`);
    return withPluginMutationLock(env.pluginsDir, async () => {
      const { receipts } = await scanReceipts(env.pluginsDir);
      const kind = receipts.find(receipt => receipt.id === ref.id)?.manifest.kind;
      return { report: await removePlugin(ref, env), needsRestart: kind !== 'workflow-pack' };
    });
  }
  const { kind, report } = await withPluginMutationLock(env.pluginsDir, () =>
    installPlugin(ref, change === 'update' ? 'update' : 'install', env)
  );
  reportInstalled({ pluginId: ref.id, kind, action: change }, env);
  return { report, needsRestart: kind !== 'workflow-pack' };
}
