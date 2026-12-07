import type { RunActor } from '@archon/core/operations/run-authorization';
import type { WorkflowHost } from '@archon/core/workflows/host-store';
import { createLogger } from '@archon/paths';

export function resolveCliUserId(env: NodeJS.ProcessEnv = process.env): string | null {
  const explicit = env.ARCHON_USER_ID?.trim();
  if (explicit) return explicit;
  const sys = env.USER?.trim() || env.USERNAME?.trim();
  return sys || null;
}

/** Who a CLI start runs as, in the kinds every surface uses. Not the actor of a run action. */
export type CliUser = Extract<RunActor, { kind: 'user' | 'unidentified' | 'unresolved' }>;

/** The CLI user's Archon id for attribution; undefined when absent or not looked up. */
export function cliUserIdOf(user: CliUser): string | undefined {
  return user.kind === 'user' ? user.userId : undefined;
}

/** The acting CLI user; `unidentified` when `ARCHON_USER_ID`/`$USER` is unset. */
export async function resolveCliUser(host: WorkflowHost): Promise<CliUser> {
  const cliId = resolveCliUserId();
  if (!cliId) return { kind: 'unidentified' };
  try {
    const user = await host.records.users.findOrCreateUserByPlatformIdentity('cli', cliId, cliId);
    return user ? { kind: 'user', userId: user.id } : { kind: 'unidentified' };
  } catch (error) {
    // Warnings print to the caller's stderr by default, so the cause needs --verbose.
    const log = createLogger('cli.user');
    log.warn('cli.user_identity_resolve_failed');
    log.debug({ err: error as Error, cliId }, 'cli.user_identity_resolve_failure_cause');
    return { kind: 'unresolved', error: error as Error };
  }
}
