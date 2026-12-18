import { type ReactElement } from 'react';
import * as skill from '../skills';
import type { ProviderKeyList, ProviderModelCatalog, StoredCredentialList } from '../skills';
import { useEntity } from '../store/cache';
import { K } from '../store/keys';
import { modelCountByBackend } from '../lib/agent-status';
import { listedModels } from '../lib/model-options';
import { SettingsSection } from './SettingsSection';
import { AgentCredentialCard } from './AgentCredentialCard';

/**
 * Settings → Agents: one card per agent (the only thing the UI calls
 * "provider"), the install's named credentials nested inside by vendor (#1956, #7822).
 * Data is the grouped `agents` matrix from GET /api/auth/providers, shared with the
 * tier/alias readiness hints via the `K.providerConnections` cache key, and the stored
 * credentials and defaults from GET /api/credential/list.
 *
 * Everyone sees which credential the install spends; only the operator or an admin
 * (`manage`) sees the controls to add, remove and choose one.
 */
export function AgentsPanel(): ReactElement {
  const { data, error } = useEntity<ProviderKeyList>(K.providerConnections, skill.listProviderKeys);
  const { data: stored, error: storedError } = useEntity<StoredCredentialList>(
    K.storedCredentials,
    skill.listStoredCredentials
  );
  // Pi's models per backend for the picker's counts: through the stored credentials the
  // install spends when Pi consumes one, else through the install's own env and login.
  // A fetch error means no counts.
  // Defensive: a server predating the #1958 grouped API can 200 without `agents`. The skew
  // window is narrow (web dist ships with the server) but the failure mode would be an
  // opaque crash instead of an empty panel (I2).
  const agents = data?.agents ?? [];
  const pi = agents.find(agent => agent.id === 'pi');
  const piScope = pi?.credentials.some(c => c.connectionConsumed) === true ? 'user' : 'install';
  const { data: piCatalog } = useEntity<ProviderModelCatalog>(K.providerModels('pi', piScope), () =>
    skill.listProviderModels('pi', piScope)
  );

  const failure = error ?? storedError;
  if (failure !== undefined) {
    return (
      <SettingsSection title="Agents">
        <p className="font-mono text-console-11 text-error">{failure.message}</p>
      </SettingsSection>
    );
  }
  if (data === undefined || stored === undefined) {
    return (
      <SettingsSection title="Agents">
        <p className="font-mono text-console-11 text-text-tertiary">Loading…</p>
      </SettingsSection>
    );
  }

  const piModelCounts = modelCountByBackend(listedModels(piCatalog));

  return (
    <SettingsSection title="Agents">
      <div className="flex flex-col gap-3 text-console-12">
        <p className="text-text-secondary">
          Each agent lists the credentials it can spend. The install stores API keys and
          subscription logins by name; runs and chats spend a project&apos;s default, else the
          install default. A vendor with stored credentials and no default refuses to run rather
          than guess. Set a project&apos;s default with{' '}
          <code className="font-mono">archon credential use --project</code>.
        </p>
        {!data.manage ? (
          <p className="font-mono text-console-11 text-text-tertiary">
            Only the operator or an admin may change stored credentials — showing status only.
          </p>
        ) : null}
        {agents.length === 0 ? (
          <p className="text-text-tertiary">No agents registered.</p>
        ) : (
          agents.map(agent => (
            <AgentCredentialCard
              key={agent.id}
              agent={agent}
              stored={stored}
              manage={data.manage}
              piModelCounts={piModelCounts}
            />
          ))
        )}
      </div>
    </SettingsSection>
  );
}
