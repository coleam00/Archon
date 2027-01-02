import {
  NO_PROVIDER_INSTALLED_MESSAGE,
  MAINTAINED_PROVIDER_IDS,
  PI_CREDENTIALS_CHECK_ID,
  isMaintainedProvider,
  type ProviderRegistry,
} from '@archon/provider-contract';
import { getRegistration, providerRegistry } from '@archon/providers';
import type { IAgentProvider } from '@archon/providers';
import { PluginRemoteError } from '@archon/provider-contract/plugin';
import { isProviderReceipt } from '@archon/plugin-manifest';
import { scanReceipts } from '@archon/plugin-manifest/store';
import { getArchonHome, getPluginsPath, BUNDLED_VERSION, BUNDLED_IS_BINARY } from '@archon/paths';
import { checkStoredCredential } from '@archon/workflows/run-preflight';
import type { MergedConfig } from '../config/config-types';
import { loadStoreSelection } from '../config/store-selection';
import { selectRunCredential } from '../credentials/run-credentials';
import * as codebaseDb from '../db/codebases';
import { registeredProjectForPath } from '../services/codebase-checkout-resolver';
import { loadMergedConfig } from './check';
import type { CheckResult } from './report';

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
    cwd,
    models = [],
    unresolved = [],
    provider,
    load = () => loadMergedConfig(cwd),
    selectStoredCredential = async vendor => {
      const project = cwd === null ? null : await registeredProjectForPath(cwd, codebaseDb);
      return selectRunCredential(project?.id, vendor);
    },
    signal = AbortSignal.timeout(20_000),
  }: {
    /** The folder whose project's config and credential default apply, or null for the install's. */
    cwd: string | null;
    models?: Iterable<string>;
    unresolved?: readonly string[];
    provider?: Pick<IAgentProvider, 'diagnose' | 'resolveCredentialModel'>;
    /** The config whose `assistants.<id>` the provider is diagnosed with. */
    load?: () => Promise<Pick<MergedConfig, 'assistants'>>;
    selectStoredCredential?: (vendor: string) => ReturnType<typeof selectRunCredential>;
    signal?: AbortSignal;
  }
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
  let resolveModel: IAgentProvider['resolveCredentialModel'];
  try {
    // The factory, not getAgentProvider: a diagnostic is not a run.
    provider ??= getRegistration(id).factory();
    if (!provider.diagnose)
      return [{ label: `${id} diagnostics`, status: 'skip', message: 'no diagnostics hook' }];
    diagnose = provider.diagnose.bind(provider);
    resolveModel = provider.resolveCredentialModel?.bind(provider);
    assistantConfig = (await load()).assistants[id];
  } catch (error) {
    return failed(`${id} diagnostics`, error);
  }
  /** The row of the stored credential a run would spend, or undefined when it spends none. */
  const storedRow = async (
    label: string,
    model: string | undefined
  ): Promise<CheckResult | undefined> => {
    // Without a model there is no vendor to select for, and the native row says to set one.
    const resolved =
      model ??
      (await resolveModel?.({ cwd: cwd ?? getArchonHome(), assistantConfig }).catch(
        () => undefined
      ));
    try {
      const stored = await checkStoredCredential(
        {
          providers: providerRegistry,
          credentialStore: await loadStoreSelection(),
          selectRunCredential: (_codebaseId, vendor) => selectStoredCredential(vendor),
        },
        {},
        {
          provider: id,
          model: resolved,
          vendor: getRegistration(id).credentials.vendorFor(resolved),
        }
      );
      if (!stored.connected) return undefined;
      const name = `stored credential '${stored.selected.name}' (${stored.selected.scope} default)`;
      return stored.inconclusive
        ? {
            label,
            status: 'warn',
            message: `Could not verify ${name}: ${stored.inconclusive.evidence}`,
          }
        : { label, status: 'pass', message: `Runs use ${name}` };
    } catch (error) {
      return {
        label,
        status: 'fail',
        message: error instanceof Error ? error.message : String(error),
      };
    }
  };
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
            const label = `${subject}: ${check.label}`;
            const stored =
              check.id === PI_CREDENTIALS_CHECK_ID ? await storedRow(label, model) : undefined;
            return (
              stored ?? {
                label,
                status: check.status === 'ok' ? 'pass' : check.status,
                message: `${check.message}${check.remedy ? ` Remedy: ${check.remedy}` : ''}`,
              }
            );
          })
        );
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
    },
  ];
}
