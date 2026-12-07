import type { WorkflowHost } from '@archon/core/workflows/host-store';
import { createLogger } from '@archon/paths';

export function resolveCliUserId(env: NodeJS.ProcessEnv = process.env): string | null {
  const explicit = env.ARCHON_USER_ID?.trim();
  if (explicit) return explicit;
  const sys = env.USER?.trim() || env.USERNAME?.trim();
  return sys || null;
}

/**
 * The acting CLI user's Archon id; empty when `ARCHON_USER_ID`/`$USER` is unset.
 * Attribution is best-effort by design: a run must not fail because the user table could
 * not be reached. The error is kept because a run that resolves a model through this
 * user's AI preferences does need the record.
 */
export async function resolveCliUserRecord(
  host: WorkflowHost
): Promise<{ cliUserId?: string; cliUserLookupError?: Error }> {
  const cliId = resolveCliUserId();
  if (!cliId) return {};
  try {
    const cliUser = await host.records.users.findOrCreateUserByPlatformIdentity(
      'cli',
      cliId,
      cliId
    );
    return { cliUserId: cliUser?.id };
  } catch (error) {
    createLogger('cli.user').warn(
      { err: error as Error, cliId },
      'cli.user_identity_resolve_failed'
    );
    return { cliUserLookupError: error as Error };
  }
}
