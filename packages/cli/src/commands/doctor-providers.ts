import {
  noDefaultProviderMessage,
  MAINTAINED_PROVIDER_IDS,
  isMaintainedProvider,
  type ProviderRegistry,
} from '@archon/provider-contract';
import { getRegistration, providerRegistry } from '@archon/providers';
import type { IAgentProvider } from '@archon/providers';
import { PluginRemoteError } from '@archon/provider-contract/plugin';
import { isProviderReceipt } from '@archon/plugin-manifest';
import { scanReceipts } from '@archon/plugin-manifest/store';
import { getPluginsPath, BUNDLED_VERSION, BUNDLED_IS_BINARY } from '@archon/paths';
import type { MergedConfig } from '@archon/core';
import { loadMergedConfig, type CheckResult } from './doctor-check';

async function loadInstalledProviderInventory() {
  const { receipts, broken } = await scanReceipts(getPluginsPath());
  return {
    versions: new Map(
      receipts
        .filter(isProviderReceipt)
        .map(receipt => [receipt.descriptor.id, receipt.descriptor.version])
    ),
    notices: broken.map(entry => entry.message),
  };
}

export async function checkInstalledProviders(
  registry: ProviderRegistry = providerRegistry,
  loadInventory: () => Promise<{
    versions: ReadonlyMap<string, string>;
    notices: readonly string[];
  }> = loadInstalledProviderInventory,
  allowEmptyProviderInventory = false
): Promise<CheckResult> {
  const label = 'Installed providers';
  try {
    const { versions, notices } = await loadInventory();
    const installed = registry.list();
    const unavailable = [
      ...new Set([
        ...notices,
        ...[...MAINTAINED_PROVIDER_IDS, ...versions.keys()]
          .map(id => registry.unavailable?.(id))
          .filter((reason): reason is string => reason !== undefined),
      ]),
    ];
    if (allowEmptyProviderInventory && registry.list().length === 0 && unavailable.length === 0)
      return { label, status: 'skip', message: 'Discovered workflows need no provider' };
    const lines = installed.map(provider => {
      const version =
        !BUNDLED_IS_BINARY && isMaintainedProvider(provider.id)
          ? BUNDLED_VERSION
          : (versions.get(provider.id) ??
            (provider.builtIn ? BUNDLED_VERSION : 'version not reported'));
      return `${provider.id} (${version})`;
    });
    const status = installed.length === 0 || unavailable.length > 0 ? 'fail' : 'pass';
    return {
      label,
      status,
      message: [
        installed.length > 0 ? lines.join(', ') : noDefaultProviderMessage(registry),
        ...unavailable,
        ...(installed.length > 0 && unavailable.length === 0
          ? []
          : [
              'Adding a provider connects Archon to your agent CLI or SDK; it does not install that CLI.',
            ]),
      ].join('\n    '),
    };
  } catch (error) {
    return {
      label,
      status: 'fail',
      message: error instanceof Error ? error.message : String(error),
    };
  }
}

/** Runs a provider's diagnostics, against `model` when the caller resolved one for it. */
export async function checkProviderDiagnostics(
  id: string,
  {
    model,
    provider,
    load = () => loadMergedConfig(process.cwd()),
    signal = AbortSignal.timeout(20_000),
  }: {
    model?: string;
    provider?: Pick<IAgentProvider, 'diagnose'>;
    load?: () => Promise<Pick<MergedConfig, 'assistants'>>;
    signal?: AbortSignal;
  } = {}
): Promise<CheckResult[]> {
  const label = `${id} diagnostics`;
  try {
    // The factory, not getAgentProvider: a diagnostic is not a run.
    provider ??= getRegistration(id).factory();
    if (!provider.diagnose) return [{ label, status: 'skip', message: 'no diagnostics hook' }];
    const config = await load();
    const diagnostics = await provider.diagnose({
      assistantConfig: config.assistants[id],
      ...(model !== undefined ? { model } : {}),
      signal,
    });
    return diagnostics.checks.map(check => ({
      label: `${id}: ${check.label}`,
      status: check.status === 'ok' ? 'pass' : check.status,
      message: `${check.message}${check.remedy ? ` Remedy: ${check.remedy}` : ''}`,
    }));
  } catch (error) {
    if (error instanceof PluginRemoteError && error.code === -32601)
      return [{ label, status: 'skip', message: 'no diagnostics hook' }];
    return [
      { label, status: 'fail', message: error instanceof Error ? error.message : String(error) },
    ];
  }
}

/** The row for a registered provider that nothing selects; its diagnostics do not run. */
export function unusedProviderDiagnostics(id: string): CheckResult[] {
  return [
    {
      label: `${id} diagnostics`,
      status: 'skip',
      message:
        'present but unused: no default provider, tier, alias or discovered workflow selects it',
    },
  ];
}
