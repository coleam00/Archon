/**
 * Vendor catalog derived from provider registrations (#1955).
 *
 * The connectable-credential surface is the union of every registered agent's
 * `credentials` declaration — there is no hand-maintained list. Each entry
 * records which agents consume the vendor, powering the agent → credential
 * matrix (GET /api/auth/providers and the boot credential warning) and the
 * connect-time validation.
 *
 * Requires the provider registry to be bootstrapped (registerHostProviders) —
 * all process entrypoints do this before serving requests.
 */
import { getRegisteredProviders, type CredentialKind } from '@archon/providers';
import {
  consumesStoredCredential,
  hasInstallCredentialEnv,
  type CredentialSpec,
  type StoredCredentialKind,
} from '@archon/provider-contract';
import { isAmbientConfigured } from './ambient';
import { KNOWN_VENDORS, normalizeCredentialVendor } from './delivery';
import { SUBSCRIPTION_PROVIDERS } from './oauth-providers';

export interface VendorCatalogEntry {
  vendor: string;
  displayName: string;
  /** Union of kinds across all agents that declare this vendor. */
  kinds: CredentialKind[];
  /** Agent provider ids that consume this vendor. */
  agents: string[];
}

/**
 * Build the vendor catalog from the registry's static credential declarations.
 * Agents with a `dynamic` catalog contribute nothing here — they resolve their
 * credentials at runtime.
 *
 * Throws when a registration declares an `api_key` vendor the delivery map
 * cannot deliver — that is a registration bug and must fail loud, not surface
 * as a connect-then-silently-undeliverable credential.
 */
export function getVendorCatalog(): Map<string, VendorCatalogEntry> {
  const catalog = new Map<string, VendorCatalogEntry>();
  for (const reg of getRegisteredProviders()) {
    if (reg.credentials.kind !== 'static') continue;
    for (const spec of reg.credentials.specs) {
      mergeVendorSpec(catalog, reg.id, spec);
    }
  }
  for (const entry of catalog.values()) {
    if (entry.kinds.includes('api_key') && !KNOWN_VENDORS.has(entry.vendor)) {
      throw new Error(
        `Provider(s) ${entry.agents.join(', ')} declare credential vendor '${entry.vendor}' ` +
          '(api_key) but the delivery map has no rule for it.'
      );
    }
  }
  return catalog;
}

function mergeVendorSpec(
  catalog: Map<string, VendorCatalogEntry>,
  agent: string,
  spec: CredentialSpec
): void {
  const existing = catalog.get(spec.vendor);
  if (existing) {
    existing.agents.push(agent);
    for (const k of spec.kinds) {
      if (!existing.kinds.includes(k)) existing.kinds.push(k);
    }
  } else {
    catalog.set(spec.vendor, {
      vendor: spec.vendor,
      displayName: spec.displayName,
      kinds: [...spec.kinds],
      agents: [agent],
    });
  }
}

/** Sorted vendor ids a user can connect an API key for. */
export function listConnectableVendors(): string[] {
  return [...getVendorCatalog().values()]
    .filter(e => e.kinds.includes('api_key'))
    .map(e => e.vendor)
    .sort();
}

/** Whether `id` (vendor-canonical or legacy agent-keyed) is API-key connectable. */
export function isConnectableVendor(id: string): boolean {
  const entry = getVendorCatalog().get(normalizeCredentialVendor(id));
  return !!entry && entry.kinds.includes('api_key');
}

// ---- Agent → credential matrix (GET /api/auth/providers `agents`) ----------

/**
 * One credential a given agent consumes, with connection/detection state.
 */
export interface AgentCredentialStatus {
  vendor: string;
  displayName: string;
  kinds: CredentialKind[];
  /** The kind of the stored credential the install spends for this vendor, or null. */
  connected: StoredCredentialKind | null;
  /**
   * Whether this agent uses `connected`. A stored Claude subscription is shown on Pi's
   * Anthropic row but is not Pi's credential, and is managed on the Claude card.
   */
  connectionConsumed: boolean;
  /** Whether subscription (OAuth) login is currently connectable (gates included). */
  subscriptionAvailable: boolean;
  /** Whether the server process env already carries this vendor's key. */
  installEnv: boolean;
  /** Ambient chains only: detected in the server environment. */
  ambientConfigured?: boolean;
  /** Whether this credential authenticates the agent: a consumed connection, install env or ambient. */
  usable: boolean;
}

/**
 * Whether an agent has a credential Archon can see. `not_checked` means Archon sees no
 * stored connection, env credential or ambient chain for it, and the provider's own
 * login (`IAgentProvider.checkCredential`, which every provider implements) was not
 * run: a native `claude /login` or `codex login` may still authenticate it. This
 * function never runs that check.
 */
export type AgentReadiness = 'ready' | 'not_checked';

interface AgentCredentialMatrixBase {
  id: string;
  displayName: string;
  credentials: AgentCredentialStatus[];
}

/**
 * One agent's credential surface + readiness. A `dynamic` agent resolves its
 * credentials at runtime, so its `credentials` is empty and it carries no readiness.
 */
export type AgentCredentialMatrixEntry =
  | (AgentCredentialMatrixBase & { catalog: 'static'; readiness: AgentReadiness })
  | (AgentCredentialMatrixBase & { catalog: 'dynamic' });

/**
 * Build the per-agent credential matrix. This is the one place that decides whether
 * an agent has a credential Archon can see: GET /api/auth/providers renders it and
 * the server's boot check warns from it. `connections` are the kinds of the stored
 * credentials the install spends (`installCredentialKinds`, no secrets); pass [] at boot.
 * `env` is the environment the install credentials and ambient chains are
 * read from.
 */
export function buildAgentCredentialMatrix(
  connections: { provider: string; kind: StoredCredentialKind }[],
  env: Record<string, string | undefined>
): AgentCredentialMatrixEntry[] {
  const connectedByVendor = new Map<string, StoredCredentialKind>(
    connections.map(c => [normalizeCredentialVendor(c.provider), c.kind])
  );
  return getRegisteredProviders().map((reg): AgentCredentialMatrixEntry => {
    if (reg.credentials.kind !== 'static') {
      return { id: reg.id, displayName: reg.displayName, catalog: 'dynamic', credentials: [] };
    }
    const catalog = reg.credentials;
    const credentials = catalog.specs.map((spec): AgentCredentialStatus => {
      const connected = connectedByVendor.get(spec.vendor) ?? null;
      const connectionConsumed =
        connected !== null && consumesStoredCredential(catalog, spec.vendor, connected);
      const installEnv = hasInstallCredentialEnv(spec, env);
      const ambientConfigured = spec.kinds.includes('ambient')
        ? isAmbientConfigured(spec.vendor, env)
        : undefined;
      return {
        vendor: spec.vendor,
        displayName: spec.displayName,
        kinds: spec.kinds,
        connected,
        connectionConsumed,
        subscriptionAvailable:
          spec.kinds.includes('subscription') && SUBSCRIPTION_PROVIDERS.has(spec.vendor),
        installEnv,
        ...(ambientConfigured !== undefined ? { ambientConfigured } : {}),
        usable: connectionConsumed || installEnv || ambientConfigured === true,
      };
    });
    return {
      id: reg.id,
      displayName: reg.displayName,
      catalog: 'static',
      readiness: credentials.some(s => s.usable) ? 'ready' : 'not_checked',
      credentials,
    };
  });
}
