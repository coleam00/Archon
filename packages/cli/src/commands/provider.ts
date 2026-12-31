import { maintainedProviderPluginId } from '@archon/plugin-manifest';
import { BUNDLED_IS_BINARY } from '@archon/paths';
import { isMaintainedProvider, MAINTAINED_PROVIDER_IDS } from '@archon/provider-contract';
import { isAttachmentVerb } from '../attachment-commands';
import type { PluginEnvironment } from '@archon/core/plugins/common';
import { replacePlugin } from './plugin-install';
import { reportInstalled } from './plugin-telemetry';
import { unservedCommand } from '../routes/context';
import type { PlainExit } from '../utils/exit-codes';
import { WrongUse } from '../utils/wrong-use';

export async function providerCommand(
  subcommand: string | undefined,
  ids: readonly string[],
  env: PluginEnvironment
): Promise<PlainExit> {
  if (!isAttachmentVerb('provider', subcommand))
    return unservedCommand({ positionals: ['provider', subcommand ?? ''] });
  if (ids.length === 0) throw new WrongUse();
  try {
    const maintainedIds = ids.map(id => {
      if (!isMaintainedProvider(id))
        throw new Error(
          `Unknown maintained provider '${id}'. Choose: ${MAINTAINED_PROVIDER_IDS.join(', ')}`
        );
      return id;
    });
    if (!BUNDLED_IS_BINARY)
      throw new Error('Source checkouts run maintained providers from source.');
    for (const id of maintainedIds) {
      const pluginId = maintainedProviderPluginId(id);
      const { kind, added, readAnonymously } = await replacePlugin(
        `${pluginId}@v${env.archonVersion}`,
        env
      );
      // `archon update` moves installed providers with this command, and that is not an add.
      if (added) reportInstalled({ pluginId, kind, action: 'add', readAnonymously }, env);
    }
    return 0;
  } catch (error) {
    console.error(`Error: ${error instanceof Error ? error.message : String(error)}`);
    return 1;
  }
}
