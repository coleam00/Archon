import {
  noDefaultProviderMessage,
  MAINTAINED_PROVIDER_IDS,
  isMaintainedProvider,
  PROVIDER_INSTALL_COMMAND,
  type ProviderProblem,
  type ProviderRegistry,
} from '@archon/provider-contract';
import { getRegistration, providerRegistry } from '@archon/providers';
import type { IAgentProvider } from '@archon/providers';
import { PluginRemoteError } from '@archon/provider-contract/plugin';
import { isProviderReceipt } from '@archon/plugin-manifest';
import { scanReceipts } from '@archon/plugin-manifest/store';
import { getPluginsPath, BUNDLED_VERSION, BUNDLED_IS_BINARY } from '@archon/paths';
import type { MergedConfig } from '@archon/core';
import { fixesOf, loadMergedConfig, type CheckResult } from './doctor-check';

async function loadInstalledProviderInventory() {
  const { receipts, broken } = await scanReceipts(getPluginsPath());
  return {
    versions: new Map(
      receipts
        .filter(isProviderReceipt)
        .map(receipt => [receipt.descriptor.id, receipt.descriptor.version])
    ),
    notices: broken.map(({ message, fix }) => ({ message, fixes: fix === undefined ? [] : [fix] })),
  };
}

export async function checkInstalledProviders(
  registry: ProviderRegistry = providerRegistry,
  loadInventory: () => Promise<{
    versions: ReadonlyMap<string, string>;
    notices: readonly ProviderProblem[];
  }> = loadInstalledProviderInventory,
  allowEmptyProviderInventory = false
): Promise<CheckResult> {
  const label = 'Installed providers';
  try {
    const { versions, notices } = await loadInventory();
    const installed = registry.list();
    const unavailable = [
      ...notices,
      ...[...new Set([...MAINTAINED_PROVIDER_IDS, ...versions.keys()])].flatMap(
        id => registry.unavailable?.(id) ?? []
      ),
    ];
    if (allowEmptyProviderInventory && registry.list().length === 0 && unavailable.length === 0)
      return { label, status: 'skip', message: 'Discovered workflows need no provider', fixes: [] };
    const lines = installed.map(provider => {
      const version =
        !BUNDLED_IS_BINARY && isMaintainedProvider(provider.id)
          ? BUNDLED_VERSION
          : (versions.get(provider.id) ??
            (provider.builtIn ? BUNDLED_VERSION : 'version not reported'));
      return `${provider.id} (${version})`;
    });
    if (installed.length > 0 && unavailable.length === 0)
      return { label, status: 'pass', message: lines.join(', ') };
    return {
      label,
      status: 'fail',
      message: [
        installed.length > 0 ? lines.join(', ') : noDefaultProviderMessage(registry),
        ...unavailable.map(({ message }) => message),
        'Adding a provider connects Archon to your agent CLI or SDK; it does not install that CLI.',
      ].join('\n    '),
      fixes: [
        ...(installed.length === 0 ? [PROVIDER_INSTALL_COMMAND] : []),
        ...unavailable.flatMap(({ fixes }) => fixes),
      ],
    };
  } catch (error) {
    return {
      label,
      status: 'fail',
      message: error instanceof Error ? error.message : String(error),
      fixes: fixesOf(error),
    };
  }
}

/**
 * Runs a provider's diagnostics once per model selected for it, each row labelled with its
 * model, or once without a model when none is selected. A failure for one model is its own
 * row and does not hide the others. When selection could not read something its model may
 * depend on (`unresolved`), the model-less rows name what failed.
 */
export async function checkProviderDiagnostics(
  id: string,
  {
    models = [],
    unresolved = [],
    provider,
    load = () => loadMergedConfig(process.cwd()),
    signal = AbortSignal.timeout(20_000),
  }: {
    models?: Iterable<string>;
    unresolved?: readonly string[];
    provider?: Pick<IAgentProvider, 'diagnose'>;
    load?: () => Promise<Pick<MergedConfig, 'assistants'>>;
    signal?: AbortSignal;
  } = {}
): Promise<CheckResult[]> {
  const failed = (label: string, error: unknown): CheckResult[] =>
    error instanceof PluginRemoteError && error.code === -32601
      ? [{ label, status: 'skip', message: 'no diagnostics hook', fixes: [] }]
      : [
          {
            label,
            status: 'fail',
            message: error instanceof Error ? error.message : String(error),
            fixes: fixesOf(error),
          },
        ];
  let diagnose: NonNullable<IAgentProvider['diagnose']>;
  let assistantConfig: Record<string, unknown> | undefined;
  try {
    // The factory, not getAgentProvider: a diagnostic is not a run.
    provider ??= getRegistration(id).factory();
    if (!provider.diagnose)
      return [
        { label: `${id} diagnostics`, status: 'skip', message: 'no diagnostics hook', fixes: [] },
      ];
    diagnose = provider.diagnose.bind(provider);
    assistantConfig = (await load()).assistants[id];
  } catch (error) {
    return failed(`${id} diagnostics`, error);
  }
  const selected = [...models];
  const runs = selected.length > 0 ? selected : [undefined];
  const rows = await Promise.all(
    runs.map(async model => {
      const subject =
        model !== undefined
          ? `${id} (${model})`
          : unresolved.length > 0
            ? `${id} (model not resolved: ${unresolved.join('; ')})`
            : id;
      try {
        const diagnostics = await diagnose({
          assistantConfig,
          ...(model !== undefined ? { model } : {}),
          signal,
        });
        return diagnostics.checks.map(({ label, status, message, remedy }): CheckResult => {
          const row = {
            label: `${subject}: ${label}`,
            message: `${message}${remedy ? ` Remedy: ${remedy}` : ''}`,
          };
          return status === 'ok'
            ? { ...row, status: 'pass' }
            : { ...row, status, fixes: remedy ? [remedy] : [] };
        });
      } catch (error) {
        return failed(`${subject} diagnostics`, error);
      }
    })
  );
  return rows.flat();
}

/** The row for a registered provider that nothing selects; its diagnostics do not run. */
export function unusedProviderDiagnostics(id: string): CheckResult[] {
  return [
    {
      label: `${id} diagnostics`,
      status: 'skip',
      message:
        'present but unused: no default provider, tier, alias or discovered workflow selects it',
      fixes: [],
    },
  ];
}
