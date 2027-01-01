import { validateCommand } from '@archon/paths/plugin-process';
import { buildProviderSubprocessEnv } from '@archon/provider-contract';
import { connectProvider, type ProviderPluginDescriptor } from '@archon/provider-contract/plugin';
import { inspectPlugin } from '../inspect-plugin';

export async function inspectProviderPlugin(executable: string): Promise<ProviderPluginDescriptor> {
  const invalid = validateCommand(executable);
  if (invalid) throw new Error(invalid);
  const label = `Provider plugin ${executable}`;
  return await inspectPlugin(
    {
      argv: [executable],
      env: buildProviderSubprocessEnv({}),
      label,
      failure: `${label} failed initialize; no provider was installed`,
    },
    async io => (await connectProvider(io)).descriptor
  );
}
