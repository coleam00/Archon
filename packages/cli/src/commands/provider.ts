import { maintainedProviderPluginId } from '@archon/plugin-manifest';
import { BUNDLED_IS_BINARY } from '@archon/paths';
import { isMaintainedProvider, MAINTAINED_PROVIDER_IDS } from '@archon/provider-contract';
import { attachmentUsage, isAttachmentVerb } from '../attachment-commands';
import type { PluginEnvironment } from '@archon/core/plugins/common';
import { replacePlugin } from '@archon/core/plugins/install';
import { reportInstalled } from '@archon/core/plugins/telemetry';
import type { PlainExit } from '../utils/exit-codes';

export async function providerCommand(
  subcommand: string | undefined,
  ids: readonly string[],
  env: PluginEnvironment
): Promise<PlainExit> {
  try {
    if (!isAttachmentVerb('provider', subcommand) || ids.length === 0) {
      throw new Error(attachmentUsage('provider'));
    }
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
      const { kind, added, report } = await replacePlugin(`${pluginId}@v${env.archonVersion}`, env);
      for (const line of report) console.log(line);
      // `archon update` moves installed providers with this command, and that is not an add.
      if (added) reportInstalled({ pluginId, kind, action: 'add' }, env);
    }
    return 0;
  } catch (error) {
    console.error(`Error: ${error instanceof Error ? error.message : String(error)}`);
    return 1;
  }
}
