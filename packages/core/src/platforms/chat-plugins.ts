import { tellOperator } from '@archon/paths/operator-warning';
import { join } from 'node:path';
import { createLogger } from '@archon/paths';
import { receiptPath } from '@archon/plugin-manifest/store';
import type { ChatPluginDescriptor } from '@archon/chat-contract';
import { isChatReceipt, pluginExecutableFile } from '@archon/plugin-manifest';
import { loadRuntimeReceipts } from '../utils/plugin-receipts';
import type { PlatformPolicy } from './types';

export interface LoadedChatPlugin {
  descriptor: ChatPluginDescriptor;
  argv: readonly [string, ...string[]];
  /** The config file and entry that run it. An installed plugin has none. */
  configSource?: string;
}

export interface InstalledChatPlugin extends LoadedChatPlugin {
  receiptId: string;
}

/**
 * The installed chat plugins this host can run. A host reads them once and uses that result
 * for policies, id collisions and startup, so a receipt that cannot start owns none of them.
 */
export async function loadChatPlugins(pluginsDir: string): Promise<InstalledChatPlugin[]> {
  const ids = new Set<string>();
  return (await loadRuntimeReceipts(pluginsDir)).filter(isChatReceipt).flatMap(receipt => {
    const { id: receiptId, descriptor, files, manifest } = receipt;
    const executable = pluginExecutableFile(manifest, process.platform);
    if (!files.some(file => file.path === executable)) {
      createLogger('core.chat-plugins').warn(
        {
          receipt: receiptPath(pluginsDir, receiptId),
          reason: 'receipt does not own its executable',
        },
        `Plugin unavailable. Run archon plugin update ${receiptId} or archon plugin remove ${receiptId}`
      );
      tellOperator(
        `Plugin ${receiptId} is unavailable: its receipt does not own its executable. Run archon plugin update ${receiptId} or archon plugin remove ${receiptId}`
      );
      return [];
    }
    if (ids.has(descriptor.id))
      throw new Error(`Duplicate installed chat platform ${descriptor.id}`);
    ids.add(descriptor.id);
    return [{ receiptId, descriptor, argv: [join(pluginsDir, executable)] }];
  });
}

/**
 * A CLI command passes only the installed plugins: it does not start a configured one to learn
 * its policy, so there cleanup keeps that platform's workspaces as it does for any platform it
 * does not know.
 */
export function platformPolicies(
  defaults: readonly PlatformPolicy[],
  plugins: readonly LoadedChatPlugin[]
): PlatformPolicy[] {
  const ids = new Set(plugins.map(({ descriptor }) => descriptor.id));
  return [
    ...defaults.filter(policy => !ids.has(policy.id)),
    ...plugins.map(({ descriptor }) => ({ id: descriptor.id, ...descriptor.policy })),
  ];
}
