import {
  consumesStoredCredential,
  NO_PROVIDER_INSTALLED_MESSAGE,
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
import { selectRunCredential } from '@archon/core/credentials/run-credentials';
import { assertCredentialStatus } from '@archon/workflows/run-preflight';
import { findCodebaseForCheckoutPath } from '@archon/core/services/codebase-checkout-resolver';
import * as codebaseDb from '@archon/core/db/codebases';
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
        installed.length > 0 ? lines.join(', ') : NO_PROVIDER_INSTALLED_MESSAGE,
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
    cwd = process.cwd(),
    selectStoredCredential = async (vendor: string) => {
      const codebase = await findCodebaseForCheckoutPath(cwd, codebaseDb);
      return selectRunCredential(codebase?.id, vendor);
    },
    signal = AbortSignal.timeout(20_000),
  }: {
    models?: Iterable<string>;
    unresolved?: readonly string[];
    provider?: Pick<IAgentProvider, 'diagnose' | 'resolveCredentialModel'>;
    cwd?: string;
    selectStoredCredential?: (vendor: string) => ReturnType<typeof selectRunCredential>;
    load?: () => Promise<Pick<MergedConfig, 'assistants'>>;
    signal?: AbortSignal;
  } = {}
): Promise<CheckResult[]> {
  const failed = (label: string, error: unknown): CheckResult[] =>
    error instanceof PluginRemoteError && error.code === -32601
      ? [{ label, status: 'skip', message: 'no diagnostics hook' }]
      : [
          {
            label,
            status: 'fail',
            message: error instanceof Error ? error.message : String(error),
          },
        ];
  let diagnose: NonNullable<IAgentProvider['diagnose']>;
  let assistantConfig: Record<string, unknown> | undefined;
  let resolveCredentialModel: IAgentProvider['resolveCredentialModel'];
  try {
    // The factory, not getAgentProvider: a diagnostic is not a run.
    provider ??= getRegistration(id).factory();
    if (!provider.diagnose)
      return [{ label: `${id} diagnostics`, status: 'skip', message: 'no diagnostics hook' }];
    diagnose = provider.diagnose.bind(provider);
    resolveCredentialModel = provider.resolveCredentialModel?.bind(provider);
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
        return await Promise.all(
          diagnostics.checks.map(async (check): Promise<CheckResult> => {
            if (id === 'pi' && check.id === 'pi-credentials') {
              const stored = await checkStoredPiCredential({
                label: `${subject}: ${check.label}`,
                model,
                cwd,
                assistantConfig,
                resolveCredentialModel,
                selectStoredCredential,
              });
              if (stored) return stored;
            }
            return {
              label: `${subject}: ${check.label}`,
              status: check.status === 'ok' ? 'pass' : check.status,
              message: `${check.message}${check.remedy ? ` Remedy: ${check.remedy}` : ''}`,
            };
          })
        );
      } catch (error) {
        return failed(`${subject} diagnostics`, error);
      }
    })
  );
  return rows.flat();
}

async function checkStoredPiCredential({
  label,
  model,
  cwd,
  assistantConfig,
  resolveCredentialModel,
  selectStoredCredential,
}: {
  label: string;
  model: string | undefined;
  cwd: string;
  assistantConfig: Record<string, unknown> | undefined;
  resolveCredentialModel: IAgentProvider['resolveCredentialModel'];
  selectStoredCredential: (vendor: string) => ReturnType<typeof selectRunCredential>;
}): Promise<CheckResult | undefined> {
  const resolved = model ?? (await resolveCredentialModel?.({ cwd, assistantConfig }));
  const catalog = getRegistration('pi').credentials;
  const vendor = catalog.vendorFor(resolved);
  if (!vendor) return undefined;
  const selection = await selectStoredCredential(vendor);
  if (selection.state === 'refused') return { label, status: 'fail', message: selection.message };
  if (selection.state !== 'stored' || !consumesStoredCredential(catalog, vendor, selection.kind))
    return undefined;
  const status = await selection.getStatus();
  try {
    const inconclusive = assertCredentialStatus(
      { provider: 'pi', vendor, model: resolved },
      status
    );
    return {
      label,
      status: inconclusive ? 'warn' : 'pass',
      message: `Stored credential '${selection.name}': ${status.state}${'evidence' in status ? `: ${status.evidence}` : ''}`,
    };
  } catch (error) {
    return {
      label,
      status: 'fail',
      message: error instanceof Error ? error.message : String(error),
    };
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
