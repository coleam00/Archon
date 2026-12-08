import { buildAgentCredentialMatrix } from '@archon/core';
import { getRegistration } from '@archon/providers';
import { formatCodexSetupDeprecation, readCodexSetupEnv } from '@archon/providers/codex/setup-env';

export interface BootLogEvent {
  level: 'warn';
  fields: Record<string, unknown>;
  msg: string;
}

/**
 * The boot AI-credential report as data. Readiness comes from the same matrix that
 * GET /api/auth/providers renders, so boot and the console agree. Boot never exits on
 * it: an agent with no credential Archon can see may still be signed in natively, and
 * a run refuses an agent that cannot authenticate at preflight. Fields carry env
 * names only, never values.
 */
export function checkAiAuth(env: Record<string, string | undefined>): BootLogEvent[] {
  const events: BootLogEvent[] = [];
  const { deprecated } = readCodexSetupEnv(env);
  if (deprecated.length > 0) {
    events.push({
      level: 'warn',
      fields: { hint: formatCodexSetupDeprecation(deprecated) },
      msg: 'codex_setup_env_deprecated',
    });
  }
  for (const agent of buildAgentCredentialMatrix([], env)) {
    if (agent.catalog !== 'static' || agent.readiness !== 'not_checked') continue;
    const { credentials } = getRegistration(agent.id);
    events.push({
      level: 'warn',
      fields: {
        provider: agent.id,
        checked:
          credentials.kind === 'static'
            ? [...new Set(credentials.specs.flatMap(s => s.envVars ?? []))]
            : [],
        hint:
          'Archon sees no credential for this agent; its own login was not checked. ' +
          'Check it in Settings > Agents or with `archon doctor`; a run refuses it at preflight ' +
          'if it cannot authenticate.',
      },
      msg: 'agent_credential_not_checked',
    });
  }
  return events;
}
