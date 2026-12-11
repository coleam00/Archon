import { type ReactElement } from 'react';
import * as skill from '../skills';
import type { ProviderKeyList, ProviderModelCatalog } from '../skills';
import { useEntity } from '../store/cache';
import { K } from '../store/keys';
import { HttpError } from '../lib/http';
import { modelCountByBackend } from '../lib/agent-status';
import { listedModels } from '../lib/model-options';
import { SettingsSection } from './SettingsSection';
import { AgentCredentialCard } from './AgentCredentialCard';

/**
 * Settings → Agents: one card per agent (the only thing the UI calls
 * "provider"), credentials nested inside (#1956, replacing the flat
 * "Provider Auth" dropdown). Data is the grouped `agents` matrix from
 * GET /api/auth/providers (#1955), shared with the tier/alias readiness hints
 * via the `K.providerConnections` cache key.
 *
 * Renders `null` on a 401 (an install that distinct users reach, and this
 * request has no identity). When the caller cannot connect credentials
 * (`enabled: false`: the request carries no signed-in identity, a solo request without one)
 * the cards still render as install-level status (install env / ambient
 * detection) — only the connect affordances hide.
 */
export function AgentsPanel(): ReactElement | null {
  const { data, error } = useEntity<ProviderKeyList>(K.providerConnections, skill.listProviderKeys);
  // Pi's models per backend for the picker's counts: the caller's own connections when
  // they can connect credentials, else the install's. A fetch error means no counts.
  const piScope = data?.enabled === true ? 'user' : 'install';
  const { data: piCatalog } = useEntity<ProviderModelCatalog>(K.providerModels('pi', piScope), () =>
    skill.listProviderModels('pi', piScope)
  );

  // 401 = an identified install and no identity: nothing to show this caller.
  if (error instanceof HttpError && error.status === 401) return null;
  if (error !== undefined) {
    return (
      <SettingsSection title="Agents">
        <p className="font-mono text-console-11 text-error">{error.message}</p>
      </SettingsSection>
    );
  }
  if (data === undefined) {
    return (
      <SettingsSection title="Agents">
        <p className="font-mono text-console-11 text-text-tertiary">Loading…</p>
      </SettingsSection>
    );
  }

  const piModelCounts = modelCountByBackend(listedModels(piCatalog));
  // Defensive: a server predating the #1958 grouped API can 200 without
  // `agents`. The skew window is narrow (web dist ships with the server) but
  // the failure mode would be an opaque crash instead of an empty panel (I2).
  const agents = data.agents ?? [];

  return (
    <SettingsSection title="Agents">
      <div className="flex flex-col gap-3 text-console-12">
        <p className="text-text-secondary">
          Each agent lists the credentials it can spend. Connect a key or subscription inside the
          agent you want to run — runs and chats you start bill to your credential instead of the
          shared install key.
        </p>
        {!data.enabled ? (
          <p className="font-mono text-console-11 text-text-tertiary">
            This request carries no signed-in identity, so it cannot connect a credential — showing
            install-level status only.
          </p>
        ) : null}
        {agents.length === 0 ? (
          <p className="text-text-tertiary">No agents registered.</p>
        ) : (
          agents.map(agent => (
            <AgentCredentialCard
              key={agent.id}
              agent={agent}
              connections={data.connections}
              connectEnabled={data.enabled}
              piModelCounts={piModelCounts}
            />
          ))
        )}
      </div>
    </SettingsSection>
  );
}
