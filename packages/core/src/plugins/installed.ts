/** The plugins of this install, as `archon plugin list --json` and the console read them. */
import { isBinaryReceipt, type PluginManifest } from '@archon/plugin-manifest';
import { scanReceipts } from '@archon/plugin-manifest/store';
import {
  brokenReceiptRepair,
  type InstalledPluginsEnvironment,
  type ReceiptRepair,
} from './common';
import { configuredChatPlugins, configuredForgePlugins, type ConfiguredPlugin } from './configured';
import { pluginUpdates, type PluginUpdate } from './updates';

/** A plugin the config runs from a command, or why it cannot be used. */
export type ConfiguredRow = { kind: 'forge' | 'chat' } & (
  | ConfiguredPlugin
  // The config block itself could not be read, so no entry can be named.
  | { problem: string }
);

/** A config that cannot be read becomes one row, so the installed plugins are still listed. */
async function configuredRows(
  kind: ConfiguredRow['kind'],
  read: Promise<ConfiguredPlugin[]>
): Promise<ConfiguredRow[]> {
  try {
    return (await read).map(entry => ({ kind, ...entry }));
  } catch (error) {
    return [{ kind, problem: (error as Error).message }];
  }
}

export interface InstalledPlugin {
  id: string;
  kind: PluginManifest['kind'];
  name: string;
  /** Null for a workflow pack installed from its default branch. */
  tag: string | null;
  commit: string;
  /** The Archon versions it accepts; null when it declares none. */
  archon: string | null;
  /** The file it runs; absent for a workflow pack. */
  executable?: string;
  /** What `archon plugin update` would do; present when asked for. */
  update?: PluginUpdate;
}

export interface BrokenPlugin {
  id: string;
  state: 'unavailable' | 'unreadable';
  /** Why it cannot be used, and the command that repairs or removes it. */
  message: string;
  /** The `archon plugin` changes offered as a repair; the message may name another way. */
  repairs: ReceiptRepair[];
}

export interface InstalledPlugins {
  plugins: InstalledPlugin[];
  broken: BrokenPlugin[];
  configured: ConfiguredRow[];
}

/** `updates` also asks GitHub what an update would install for each plugin. */
export async function installedPlugins(
  env: InstalledPluginsEnvironment,
  { updates = false }: { updates?: boolean } = {}
): Promise<InstalledPlugins> {
  const scan = await scanReceipts(env.pluginsDir);
  const [forges, chats, updateOf] = await Promise.all([
    configuredRows('forge', configuredForgePlugins(env.configPath)),
    configuredRows('chat', configuredChatPlugins(env.configPath, env.pluginsDir)),
    updates ? pluginUpdates(scan, env) : undefined,
  ]);
  return {
    plugins: scan.receipts.map(receipt => {
      const update = updateOf?.get(receipt.id);
      return {
        id: receipt.id,
        kind: receipt.manifest.kind,
        name: receipt.manifest.name,
        tag: receipt.tag ?? null,
        commit: receipt.commit,
        archon: receipt.manifest.compatibility?.archon ?? null,
        ...(isBinaryReceipt(receipt) ? { executable: receipt.manifest.executable } : {}),
        ...(update ? { update } : {}),
      };
    }),
    broken: scan.broken.map(entry => ({
      id: entry.id,
      state: entry.unavailableReason ? 'unavailable' : 'unreadable',
      ...brokenReceiptRepair(entry),
    })),
    configured: [...forges, ...chats],
  };
}
