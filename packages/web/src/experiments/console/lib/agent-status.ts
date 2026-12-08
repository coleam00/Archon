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
  CredentialStatus,
  PiModelInfo,
  ProviderKeyConnection,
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
 * Status text for a row whose stored connection this agent does not consume (a Claude
 * subscription on Pi's Anthropic row). One credential is stored per vendor, so connecting a
 * key on that row would replace the other agent's connection; the row instead points at the
 * env channel, which the agent reads alongside the stored connection. Null when the
 * connection is consumed or absent.
 */
export function unconsumedConnectionNote(c: AgentCredentialStatus): string | null {
  if (c.connected === null || c.connectionConsumed) return null;
  const stored = c.connected === 'oauth' ? 'subscription' : 'key';
  return `${stored} used by another agent · to use ${c.displayName} here, set its API key in the install or codebase env`;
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
 * agents data is unavailable (solo/401), the agent is unknown, the catalog is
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

/** What the console says about the result of an agent's own login check. */
export function nativeCheckVerdict(status: CredentialStatus): string {
  switch (status.state) {
    case 'usable':
      return 'signed in (native login)';
    case 'not_connected':
      return 'no login found: connect a credential';
    case 'unusable':
      return `${status.evidence}: log in again`;
    case 'check_failed':
      return status.evidence;
    case 'not_checked':
      return 'this agent cannot be checked without starting a session';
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
 * Split a large static catalog (Pi) into the three display groups. Ambient
 * credentials are status-only per #1956 even when they also accept a key.
 */
export function splitPiCredentials(agent: AgentCredentials): PiCredentialGroups {
  const active: AgentCredentialStatus[] = [];
  const addable: AgentCredentialStatus[] = [];
  const ambient: AgentCredentialStatus[] = [];
  for (const c of agent.credentials) {
    if (c.kinds.includes('ambient')) {
      ambient.push(c);
    } else if (c.connected !== null || c.installEnv) {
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

/** Model count per Pi backend id, from the (best-effort) Pi model catalog. */
export function modelCountByBackend(models: PiModelInfo[] | undefined): Map<string, number> {
  const counts = new Map<string, number>();
  for (const m of models ?? []) {
    counts.set(m.provider, (counts.get(m.provider) ?? 0) + 1);
  }
  return counts;
}

/** The user's stored label for a connected vendor, or null. */
export function connectionLabel(
  connections: ProviderKeyConnection[],
  vendor: string
): string | null {
  return connections.find(c => c.provider === vendor)?.label ?? null;
}
