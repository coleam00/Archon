import { buildProviderSubprocessEnv } from '@archon/provider-contract';
import { connectProvider, type ProviderPluginDescriptor } from '@archon/provider-contract/plugin';
import { inspectPlugin } from '../inspect-plugin';

export async function inspectProviderPlugin(executable: string): Promise<ProviderPluginDescriptor> {
  return await inspectPlugin(
    {
      argv: [executable],
      env: buildProviderSubprocessEnv({}),
    },
    async io => (await connectProvider(io)).descriptor
  );
}
