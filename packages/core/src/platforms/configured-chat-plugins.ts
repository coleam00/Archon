/** Chat plugins the install's own config runs from a command (`chat.plugins`). */
import { createLogger } from '@archon/paths';
import { pluginCommandSchema } from '@archon/paths/plugin-command';
import { identityPlatformSchema, RESERVED_CHAT_PLATFORMS } from '@archon/chat-contract/descriptor';
import { isChatReceipt } from '@archon/plugin-manifest';
import { scanReceipts } from '@archon/plugin-manifest/store';
import { readChatPluginEntries } from '../config/config-file';
import type { LoadedChatPlugin } from './chat-plugins';
import { inspectChatPlugin } from './inspect-chat-plugin';

// Strict, so a setting only a forge entry has, such as `token_env`, is refused and not ignored.
const chatPluginEntrySchema = pluginCommandSchema
  .extend({ plugin: identityPlatformSchema })
  .strict();

/** One entry, judged without starting it. `source` names the config file and the entry. */
export type ConfiguredChatPlugin = { source: string } & (
  | { kind: 'usable'; plugin: string; argv: readonly [string, ...string[]] }
  | { kind: 'refused'; reason: string }
);

export async function readConfiguredChatPlugins(
  configPath: string,
  pluginsDir: string
): Promise<ConfiguredChatPlugin[]> {
  const entries = await readChatPluginEntries(configPath);
  if (entries.length === 0) return [];
  const owners = new Map(RESERVED_CHAT_PLATFORMS);
  for (const receipt of (await scanReceipts(pluginsDir)).receipts.filter(isChatReceipt))
    owners.set(receipt.descriptor.id, `installed plugin ${receipt.id}`);
  return entries.map((raw, index) => {
    const key = `chat.plugins.${index}`;
    const source = `${key} in '${configPath}'`;
    const parsed = chatPluginEntrySchema.safeParse(raw);
    if (!parsed.success) {
      const reason = parsed.error.issues
        .map(({ path, message }) => [...path.map(String), message].join(': '))
        .join('; ');
      return { source, kind: 'refused', reason };
    }
    const { plugin, command, args } = parsed.data;
    const owner = owners.get(plugin);
    if (owner)
      return { source, kind: 'refused', reason: `chat platform ${plugin} belongs to ${owner}` };
    owners.set(plugin, key);
    return { source, kind: 'usable', plugin, argv: [command, ...args] };
  });
}

/**
 * Starts each entry once to read its descriptor, which an installed plugin has in its receipt.
 * An entry that cannot be used is logged and left out, as an unusable receipt is, so the other
 * chat plugins still run.
 */
export async function loadConfiguredChatPlugins(
  configPath: string,
  pluginsDir: string
): Promise<LoadedChatPlugin[]> {
  const load = async (configured: ConfiguredChatPlugin): Promise<LoadedChatPlugin> => {
    if (configured.kind === 'refused') throw new Error(configured.reason);
    const { plugin, argv } = configured;
    const descriptor = await inspectChatPlugin(...argv);
    if (descriptor.id !== plugin)
      throw new Error(`the entry names ${plugin}, but the plugin's own id is ${descriptor.id}`);
    return { descriptor, argv };
  };
  const loaded = await Promise.all(
    (await readConfiguredChatPlugins(configPath, pluginsDir)).map(configured =>
      load(configured).catch((error: unknown) => {
        const { source } = configured;
        const reason = (error as Error).message;
        createLogger('core.chat-plugins').error(
          { source, reason },
          `Chat plugin not loaded. ${source}: ${reason}`
        );
        return undefined;
      })
    )
  );
  return loaded.filter(plugin => plugin !== undefined);
}
