/**
 * Pure helpers for the per-agent credential cards (Settings → Agents) and the
 * readiness hints in the Model Tiers / Aliases provider dropdowns (#1956).
 *
 * All functions are side-effect free so they stay unit-testable without DOM
 * rendering — the console's testing pattern for panel logic.
 */
import type {
  AgentCredentialStatus,
  AgentCredentials,
  CredentialDefault,
  CredentialStatus,
  ProviderModel,
  StoredCredential,
  StoredCredentialList,
} from '../skills';

export type AgentReadinessState = 'ready' | 'not-checked' | 'dynamic';

export interface AgentReadiness {
  state: AgentReadinessState;
  /** Short human detail rendered next to the state dot. */
  detail: string;
}

/** Detail string for one usable credential ("Anthropic key", "subscription", …). */
function usableCredentialDetail(c: AgentCredentialStatus): string {
  if (c.connectionConsumed && c.connected === 'oauth') return 'subscription connected';
  if (c.connectionConsumed && c.connected === 'api_key') return `${c.displayName} key connected`;
  if (c.installEnv) return 'using install env';
  return 'ambient credentials detected';
}

/**
 * Status text for a row whose install default this agent cannot spend (a Claude
 * subscription on Pi's Anthropic row). The default is per vendor, so changing it here would
 * change it for the agent that spends it; the row instead points at the env channel, which
 * the agent reads alongside the stored credential. Null when the default is consumed or absent.
 */
export function unconsumedConnectionNote(c: AgentCredentialStatus): string | null {
  if (c.connected === null || c.connectionConsumed) return null;
  const stored = c.connected === 'oauth' ? 'a subscription' : 'a key';
  return `install default is ${stored} this agent cannot use · to use ${c.displayName} here, set its API key in the install or codebase env`;
}

/** One vendor's stored credentials and the defaults that name them. */
export interface VendorCredentials {
  credentials: StoredCredential[];
  /** The install default (projectKey null), or null when none is set. */
  installDefault: CredentialDefault | null;
  projectDefaults: CredentialDefault[];
  /**
   * Why runs with no project default refuse for this vendor, or null when they do not:
   * the install default names a removed credential, or credentials are stored and none is
   * the install default (Archon never guesses which one to spend).
   */
  refusal: string | null;
}

export function vendorCredentials(list: StoredCredentialList, vendor: string): VendorCredentials {
  const credentials = list.credentials.filter(c => c.vendor === vendor);
  const defaults = list.defaults.filter(d => d.vendor === vendor);
  const installDefault = defaults.find(d => d.projectKey === null) ?? null;
  let refusal: string | null = null;
  if (installDefault?.missing === true) {
    refusal = `install default '${installDefault.name}' was removed: runs refuse until it is set again`;
  } else if (installDefault === null && credentials.length > 0) {
    refusal = 'no install default: runs without a project default refuse';
  }
  return {
    credentials,
    installDefault,
    projectDefaults: defaults.filter(d => d.projectKey !== null),
    refusal,
  };
}

/**
 * Readiness summary for one agent card header. The verdict is the server's
 * `readiness` field (the source of truth — if its computation gains a dimension,
 * the UI follows automatically, I3); the helpers here only derive the human
 * *reason* label from the per-credential state. `not_checked` means Archon sees
 * no credential and did not run the agent's own login check: the agent may be
 * signed in natively, so the card offers that check rather than claiming a
 * credential is missing.
 * Multi-credential agents (Pi) summarize as a backend count; single-credential
 * agents name the credential. Dynamic agents resolve their credentials at
 * runtime, so Archon has nothing to summarize.
 */
export function agentReadiness(agent: AgentCredentials): AgentReadiness {
  if (agent.catalog === 'dynamic') {
    return { state: 'dynamic', detail: 'credentials resolved at runtime' };
  }
  if (agent.readiness === 'not_checked') {
    return { state: 'not-checked', detail: 'not checked' };
  }
  const usable = agent.credentials.filter(c => c.usable);
  if (agent.credentials.length > 1) {
    return {
      state: 'ready',
      detail: `${String(usable.length)} backend${usable.length === 1 ? '' : 's'} connected`,
    };
  }
  const first = usable[0];
  // The server reads `ready` exactly when a credential is `usable`; the fallback only
  // covers the index type.
  return { state: 'ready', detail: first ? usableCredentialDetail(first) : 'ready' };
}

/**
 * Suffix for an agent option in the tier/alias provider dropdowns, e.g.
 * " — 2 backends connected" or " — not checked". Empty string when the
 * agents data is unavailable (401 or error), the agent is unknown, the catalog is
 * dynamic (readiness unknowable without runtime introspection), or a
 * single-credential agent is simply ready (no extra signal needed).
 */
export function providerOptionHint(
  agents: AgentCredentials[] | undefined,
  providerId: string
): string {
  const agent = agents?.find(a => a.id === providerId);
  if (!agent || agent.catalog === 'dynamic') return '';
  const readiness = agentReadiness(agent);
  if (readiness.state === 'not-checked') return ' — not checked';
  return agent.credentials.length > 1 ? ` — ${readiness.detail}` : '';
}

/**
 * What the console says about the result of an agent's own credential check. It claims
 * only what the provider answered: `usable` can come from a login or from a credential the
 * agent reads from its own configuration, and `not_checked` means the provider could not
 * assess the credential this way (a Claude login, a cloud backend), not that a step is missing.
 */
export function nativeCheckVerdict(status: CredentialStatus): string {
  switch (status.state) {
    case 'usable':
      return 'usable: the agent has a working credential of its own';
    case 'not_connected':
      return 'no credential of its own: log in or connect one';
    case 'unusable':
      return `cannot be used: ${status.evidence}`;
    case 'check_failed':
      return `could not be checked: ${status.evidence}`;
    case 'not_checked':
      return `not checked: ${status.evidence ?? 'the agent could not check this credential on its own'}`;
  }
}

export interface PiCredentialGroups {
  /** Connected or install-env backends — always rendered as rows. */
  active: AgentCredentialStatus[];
  /** Connectable (api_key) backends behind the searchable "Add backend…" picker. */
  addable: AgentCredentialStatus[];
  /** Ambient cloud chains (bedrock/vertex) — status-only rows at the bottom. */
  ambient: AgentCredentialStatus[];
}

/**
 * Split a large static catalog (Pi) into the three display groups. A backend with a stored
 * credential is active even without a default, so its refusal shows. Ambient credentials
 * are status-only per #1956 even when they also accept a key.
 */
export function splitPiCredentials(
  agent: AgentCredentials,
  storedVendors: ReadonlySet<string>
): PiCredentialGroups {
  const active: AgentCredentialStatus[] = [];
  const addable: AgentCredentialStatus[] = [];
  const ambient: AgentCredentialStatus[] = [];
  for (const c of agent.credentials) {
    if (c.kinds.includes('ambient')) {
      ambient.push(c);
    } else if (c.connected !== null || c.installEnv || storedVendors.has(c.vendor)) {
      active.push(c);
    } else if (c.kinds.includes('api_key')) {
      addable.push(c);
    }
  }
  return { active, addable, ambient };
}

/** Case-insensitive search over displayName + vendor id for the backend picker. */
export function filterCredentials(
  credentials: AgentCredentialStatus[],
  query: string
): AgentCredentialStatus[] {
  const q = query.trim().toLowerCase();
  if (q === '') return credentials;
  return credentials.filter(
    c => c.displayName.toLowerCase().includes(q) || c.vendor.toLowerCase().includes(q)
  );
}

/** The `backend` of a `backend/model` ref, or null when there's no prefix. */
export function modelRefBackend(value: string): string | null {
  const i = value.indexOf('/');
  return i > 0 ? value.slice(0, i) : null;
}

/** Model count per Pi backend id (the prefix of a `backend/model` id) in a Pi listing. */
export function modelCountByBackend(
  models: readonly ProviderModel[] | undefined
): Map<string, number> {
  const counts = new Map<string, number>();
  for (const m of models ?? []) {
    const backend = modelRefBackend(m.id);
    if (backend !== null) counts.set(backend, (counts.get(backend) ?? 0) + 1);
  }
  return counts;
}
