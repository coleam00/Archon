import {
  consumesStoredCredential,
  noDefaultProviderMessage,
  unconsumedStoredCredentialReason,
  type CredentialStatus,
  type ProviderCredentialCatalog,
} from '@archon/provider-contract';
import { getRegistration, normalizeCredentialVendor, providerRegistry } from '@archon/providers';
import type { IAgentProvider } from '@archon/providers';
import { isGatewayCredential } from '@archon/providers/gateway';
import { doctorLog, loadMergedConfig, type CheckResult } from './doctor-check';
import { loadProviderDeps } from './doctor-connected-providers';
import { loadStoreSelection } from '@archon/core/config/store-selection';

export interface AssistantLoginDeps {
  assistant: string;
  assistantConfig?: Parameters<IAgentProvider['checkCredential']>[0]['assistantConfig'];
  model?: string;
  /**
   * The credential vendor the configured model uses; undefined when Archon config names no
   * model or the model's provider has no credential vendor (a Pi models.json provider).
   */
  vendor?: string;
  /** Vendors of the user's connected credentials that this assistant can use, as delivery names them. */
  connectedVendors: readonly string[];
  /** Why the connected credential for `vendor` cannot be used by this assistant, when one is connected. */
  unconsumedConnectionReason?: string;
  credentialStatus?: CredentialStatus;
  env?: Record<string, string>;
  provider: Pick<IAgentProvider, 'checkCredential'>;
}

export async function checkAssistantLogin(
  env: NodeJS.ProcessEnv = process.env,
  loadDeps: (env: NodeJS.ProcessEnv) => Promise<AssistantLoginDeps> = loadAssistantLoginDeps
): Promise<CheckResult> {
  const label = 'Assistant login';
  try {
    const deps = await loadDeps(env);
    if (
      deps.vendor !== undefined &&
      !isGatewayCredential(deps.vendor) &&
      deps.connectedVendors.includes(deps.vendor)
    ) {
      return {
        label,
        status: 'pass',
        message: `${deps.assistant}: uses the credential connected in Archon`,
      };
    }
    const status =
      deps.credentialStatus ??
      (await deps.provider.checkCredential({
        assistantConfig: deps.assistantConfig,
        model: deps.model,
        env: {
          ...Object.fromEntries(
            Object.entries(env).filter((entry): entry is [string, string] => entry[1] !== undefined)
          ),
          ...deps.env,
        },
        signal: AbortSignal.timeout(20_000),
      }));
    return assistantLoginResult(deps, status);
  } catch (error) {
    return {
      label,
      status: 'warn',
      message: `could not check assistant login: ${error instanceof Error ? error.message : String(error)}`,
    };
  }
}

function assistantLoginResult(deps: AssistantLoginDeps, status: CredentialStatus): CheckResult {
  const label = 'Assistant login';
  // A run receives every connected credential, and the model picks the one it uses. With
  // no model in Archon config (Pi falls back to its own default), doctor cannot tell
  // whether a connected credential covers a missing native login, so it warns instead.
  const connectedHint =
    !isGatewayCredential(deps.vendor) &&
    deps.model === undefined &&
    deps.connectedVendors.length > 0
      ? ` A run also receives your connected ${deps.connectedVendors.join(', ')} credential and uses it if its model is from that vendor; set a model in assistants.${deps.assistant} so doctor can tell.`
      : undefined;
  switch (status.state) {
    case 'usable':
      return { label, status: 'pass', message: `${deps.assistant}: usable` };
    case 'not_checked':
      // Nothing was verified, so this is not a pass.
      return { label, status: 'skip', message: `${deps.assistant}: not checked` };
    case 'check_failed':
      return {
        label,
        status: isGatewayCredential(deps.vendor) ? 'fail' : 'warn',
        message: `${deps.assistant}: could not be verified. ${status.evidence}`,
      };
    case 'unusable':
      return connectedHint
        ? {
            label,
            status: 'warn',
            message: `${deps.assistant}: native login cannot be used. ${status.evidence}${connectedHint}`,
          }
        : {
            label,
            status: 'fail',
            message: `${deps.assistant}: cannot be used. ${status.evidence} Log in through ${deps.assistant} or connect a credential with \`archon ai\`.`,
          };
    case 'not_connected':
      if (deps.unconsumedConnectionReason) {
        return {
          label,
          status: 'fail',
          message: `${deps.assistant}: no native credential, and ${deps.unconsumedConnectionReason}`,
        };
      }
      return connectedHint
        ? {
            label,
            status: 'warn',
            message: `${deps.assistant}: no native credential.${connectedHint}`,
          }
        : {
            label,
            status: 'fail',
            message: `${deps.assistant}: no native credential. Log in through ${deps.assistant} or connect a credential with \`archon ai\`.`,
          };
  }
}

async function loadAssistantLoginDeps(env: NodeJS.ProcessEnv): Promise<AssistantLoginDeps> {
  const config = await loadMergedConfig(process.cwd());
  if (config.assistant === undefined) throw new Error(noDefaultProviderMessage(providerRegistry));
  const configuredModel = config.assistants[config.assistant]?.model;
  const model = typeof configuredModel === 'string' ? configuredModel : undefined;
  const registration = getRegistration(config.assistant);
  const { credentials } = registration;
  const vendor = credentials.vendorFor(model, config.assistants[config.assistant]);
  const connected = await assistantConnections(env, config.assistant, credentials, vendor);
  return {
    assistant: config.assistant,
    assistantConfig: { ...(config.assistants[config.assistant] ?? {}) },
    model,
    vendor,
    ...connected,
    env: config.envVars,
    provider: registration.factory(),
  };
}

async function assistantConnections(
  env: NodeJS.ProcessEnv,
  assistant: string,
  credentials: ProviderCredentialCatalog,
  vendor: string | undefined
): Promise<
  Pick<AssistantLoginDeps, 'connectedVendors' | 'unconsumedConnectionReason' | 'credentialStatus'>
> {
  const result: Pick<
    AssistantLoginDeps,
    'connectedVendors' | 'unconsumedConnectionReason' | 'credentialStatus'
  > = { connectedVendors: [] };
  const cliId = env.ARCHON_USER_ID || env.USER || env.USERNAME;
  if (credentials.kind !== 'static' || credentials.specs.length === 0 || !cliId) return result;
  if (isGatewayCredential(vendor) && (await loadStoreSelection()) === 'files') return result;
  try {
    const deps = await loadProviderDeps();
    const user = await deps.findOrCreateUserByPlatformIdentity('cli', cliId, cliId);
    // Delivery normalizes legacy agent-keyed rows to their vendor; so does this lookup.
    const rows = (await deps.listUserProviderKeys(user.id)).map(row => ({
      provider: row.provider,
      vendor: normalizeCredentialVendor(row.provider),
      kind: row.kind,
    }));
    result.connectedVendors = [
      ...new Set(
        rows
          .filter(row => consumesStoredCredential(credentials, row.vendor, row.kind))
          .map(row => row.vendor)
      ),
    ];
    const unconsumed = rows.find(
      row => row.vendor === vendor && !result.connectedVendors.includes(row.vendor)
    );
    if (unconsumed) {
      result.unconsumedConnectionReason = unconsumedStoredCredentialReason(
        providerRegistry,
        assistant,
        unconsumed.vendor,
        unconsumed.kind
      );
    }
    if (isGatewayCredential(vendor)) {
      const selected = rows.find(row => row.vendor === vendor);
      if (selected)
        result.credentialStatus = consumesStoredCredential(credentials, vendor, selected.kind)
          ? await deps.getStoredCredentialStatus(user.id, selected.provider)
          : {
              state: 'unusable',
              source: 'archon',
              evidence: 'The selected gateway credential supports API keys only.',
            };
    }
  } catch (err) {
    // Best-effort, as in the Codex credential lookup: a failed lookup must not hide the
    // native login check, which runs as if nothing were connected. The AI credentials
    // check runs the same lookup and shows its error. The lookup reads only credential
    // metadata, never key material, so its error is safe to log.
    doctorLog().debug({ err }, 'doctor.assistant_login_credential_lookup_failed');
    if (isGatewayCredential(vendor))
      result.credentialStatus = {
        state: 'check_failed',
        source: 'archon',
        evidence: 'Could not read the selected gateway credential.',
      };
  }
  return result;
}
