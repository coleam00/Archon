import {
  consumesStoredCredential,
  noDefaultProviderMessage,
  type ProviderCredentialCatalog,
  type StoredCredentialKind,
  unconsumedStoredCredentialReason,
} from '@archon/provider-contract';
import { getRegistration, providerRegistry } from '@archon/providers';
import type { IAgentProvider } from '@archon/providers';
import { doctorLog, loadMergedConfig, type CheckResult } from './doctor-check';
import { loadProviderDeps } from './doctor-connected-providers';
import { installOperatorId } from '@archon/core/operations/operator-identity';
import {
  diagnosisFor,
  modelDecidesCredential,
  type ProviderSelectionResult,
} from './doctor-workflow-providers';

/** One credential check: a model selected for the assistant, or none. */
export interface AssistantLoginTarget {
  model?: string;
  /**
   * The credential vendor the model uses; undefined when no model resolved or the model's
   * provider has no credential vendor (a Pi models.json provider).
   */
  vendor?: string;
  /** Why the connected credential for `vendor` cannot be used by this assistant, when one is connected. */
  unconsumedConnectionReason?: string;
}

export interface AssistantLoginDeps {
  assistant: string;
  assistantConfig?: Parameters<IAgentProvider['checkCredential']>[0]['assistantConfig'];
  /**
   * One per distinct model selected for an assistant whose credential depends on its model;
   * otherwise, or when none is selected, a single model-less one.
   */
  targets: readonly AssistantLoginTarget[];
  /** Vendors of the user's connected credentials that this assistant can use, as delivery names them. */
  connectedVendors: readonly string[];
  provider: Pick<IAgentProvider, 'checkCredential'>;
}

const LABEL = 'Assistant login';

/**
 * Checks the default assistant's credential. When which credential it uses depends on the
 * model (Pi), each model doctor's selection resolved for it (tiers, aliases and workflow
 * nodes as well as `assistants.<id>.model`) is its own check, so a model set only on a tier
 * is checked like one in assistant config, and two models from one vendor can still differ
 * (Pi checks catalog membership before the native login). Any other assistant gets one check.
 */
export async function checkAssistantLogin(
  env: NodeJS.ProcessEnv,
  selection: ProviderSelectionResult,
  loadDeps: (
    env: NodeJS.ProcessEnv,
    selection: ProviderSelectionResult
  ) => Promise<AssistantLoginDeps> = loadAssistantLoginDeps
): Promise<CheckResult[]> {
  try {
    const deps = await loadDeps(env, selection);
    const named = deps.targets.length > 1;
    // A model-less check under incomplete selection says what kept the model from resolving.
    const reasons = diagnosisFor(selection, deps.assistant).unresolved;
    const notResolved = reasons.length > 0 ? ` (model not resolved: ${reasons.join('; ')})` : '';
    return await Promise.all(
      deps.targets.map(async target => {
        const result = await checkTarget(deps, target, env, named);
        return target.model === undefined && notResolved
          ? { ...result, message: `${result.message}${notResolved}` }
          : result;
      })
    );
  } catch (error) {
    return [
      {
        label: LABEL,
        status: 'warn',
        message: `could not check assistant login: ${error instanceof Error ? error.message : String(error)}`,
      },
    ];
  }
}

async function checkTarget(
  deps: AssistantLoginDeps,
  target: AssistantLoginTarget,
  env: NodeJS.ProcessEnv,
  named: boolean
): Promise<CheckResult> {
  const label = LABEL;
  // Name the model only when the assistant has more than one check, so each row says which.
  const subject = named ? `${deps.assistant} (${target.model ?? 'no model'})` : deps.assistant;
  if (target.vendor !== undefined && deps.connectedVendors.includes(target.vendor)) {
    return {
      label,
      status: 'pass',
      message: `${subject}: uses the credential connected in Archon`,
    };
  }
  const status = await deps.provider.checkCredential({
    assistantConfig: deps.assistantConfig,
    model: target.model,
    env: Object.fromEntries(
      Object.entries(env).filter((entry): entry is [string, string] => entry[1] !== undefined)
    ),
    signal: AbortSignal.timeout(20_000),
  });
  // A run receives every connected credential, and the model picks the one it uses. With
  // no model resolved (Pi falls back to its own default), doctor cannot tell whether a
  // connected credential covers a missing native login, so it warns instead.
  const connectedHint =
    target.model === undefined && deps.connectedVendors.length > 0
      ? ` A run also receives your connected ${deps.connectedVendors.join(', ')} credential and uses it if its model is from that vendor; set a model in assistants.${deps.assistant} so doctor can tell.`
      : undefined;
  switch (status.state) {
    case 'usable':
      return { label, status: 'pass', message: `${subject}: usable` };
    case 'not_checked':
      // Nothing was verified, so this is not a pass.
      return { label, status: 'skip', message: `${subject}: not checked` };
    case 'check_failed':
      return {
        label,
        status: 'warn',
        message: `${subject}: could not be verified. ${status.evidence}`,
      };
    case 'unusable':
      return connectedHint
        ? {
            label,
            status: 'warn',
            message: `${subject}: native login cannot be used. ${status.evidence}${connectedHint}`,
          }
        : {
            label,
            status: 'fail',
            message: `${subject}: cannot be used. ${status.evidence} Log in through ${deps.assistant} or connect a credential with \`archon ai\`.`,
          };
    case 'not_connected':
      if (target.unconsumedConnectionReason) {
        return {
          label,
          status: 'fail',
          message: `${subject}: no native credential, and ${target.unconsumedConnectionReason}`,
        };
      }
      return connectedHint
        ? {
            label,
            status: 'warn',
            message: `${subject}: no native credential.${connectedHint}`,
          }
        : {
            label,
            status: 'fail',
            message: `${subject}: no native credential. Log in through ${deps.assistant} or connect a credential with \`archon ai\`.`,
          };
  }
}

async function loadAssistantLoginDeps(
  env: NodeJS.ProcessEnv,
  selection: ProviderSelectionResult
): Promise<AssistantLoginDeps> {
  const config = await loadMergedConfig(process.cwd());
  const assistant = config.assistant;
  if (assistant === undefined) throw new Error(noDefaultProviderMessage(providerRegistry));
  const registration = getRegistration(assistant);
  const { credentials } = registration;
  const rows = await storedCredentialRows(env, credentials);
  const connectedVendors = [
    ...new Set(
      rows
        .filter(row => consumesStoredCredential(credentials, row.vendor, row.kind))
        .map(row => row.vendor)
    ),
  ];
  const targets = loginTargets(
    modelDecidesCredential(assistant) ? (selection.models.get(assistant) ?? []) : [],
    credentials.vendorFor
  ).map(target => {
    const unconsumed = rows.find(
      row => row.vendor === target.vendor && !connectedVendors.includes(row.vendor)
    );
    return unconsumed
      ? {
          ...target,
          unconsumedConnectionReason: unconsumedStoredCredentialReason(
            providerRegistry,
            assistant,
            unconsumed.vendor,
            unconsumed.kind
          ),
        }
      : target;
  });
  return {
    assistant,
    assistantConfig: { ...(config.assistants[assistant] ?? {}) },
    targets,
    connectedVendors,
    // The factory, not getAgentProvider: a credential check is not a run.
    provider: registration.factory(),
  };
}

/**
 * The CLI user's stored credentials, by vendor and kind; none when the assistant consumes no
 * stored vendor, there is no CLI identity, or the lookup fails.
 */
async function storedCredentialRows(
  env: NodeJS.ProcessEnv,
  credentials: ProviderCredentialCatalog
): Promise<{ vendor: string; kind: StoredCredentialKind }[]> {
  const cliId = installOperatorId(env);
  if (credentials.kind !== 'static' || credentials.specs.length === 0 || !cliId) return [];
  try {
    const { normalizeCredentialVendor } = await import('@archon/providers');
    const deps = await loadProviderDeps();
    const user = await deps.findUserByPlatformIdentity('cli', cliId);
    // Delivery normalizes legacy agent-keyed rows to their vendor; so does this lookup.
    return (user ? await deps.listUserProviderKeys(user.id) : []).map(row => ({
      vendor: normalizeCredentialVendor(row.provider),
      kind: row.kind,
    }));
  } catch (err) {
    // Best-effort, as in the Codex credential lookup: a failed lookup must not hide the
    // native login check, which runs as if nothing were connected. The AI credentials
    // check runs the same lookup and shows its error. The lookup reads only credential
    // metadata, never key material, so its error is safe to log.
    doctorLog().debug({ err }, 'doctor.assistant_login_credential_lookup_failed');
    return [];
  }
}

/** One target per selected model, or a single model-less one when none is selected. */
function loginTargets(
  models: Iterable<string>,
  vendorFor: (model: string | undefined) => string | undefined
): AssistantLoginTarget[] {
  const selected = [...models];
  return (selected.length > 0 ? selected : [undefined]).map(model => ({
    model,
    vendor: vendorFor(model),
  }));
}
