import type { RunActor } from '@archon/core/operations/run-authorization';
import { createLogger } from '@archon/paths';

export function resolveCliUserId(env: NodeJS.ProcessEnv = process.env): string | null {
  const explicit = env.ARCHON_USER_ID?.trim();
  if (explicit) return explicit;
  const sys = env.USER?.trim() || env.USERNAME?.trim();
  return sys || null;
}

/** No CLI identity resolves: `ARCHON_USER_ID`, `$USER` and `$USERNAME` are all unset or blank. */
export class CliIdentityMissingError extends Error {
  constructor() {
    super('Could not determine your CLI identity. Set ARCHON_USER_ID or $USER.');
    this.name = 'CliIdentityMissingError';
  }
}

/** The CLI identity, or throw: for commands that cannot act without one. */
export function requireCliUserId(env: NodeJS.ProcessEnv = process.env): string {
  const cliId = resolveCliUserId(env);
  if (!cliId) throw new CliIdentityMissingError();
  return cliId;
}

/** Where a CLI identity's user is found or created: the users db module or a host store. */
interface CliUserStore<U> {
  findOrCreateUserByPlatformIdentity(platform: 'cli', id: string, displayName?: string): Promise<U>;
}

/**
 * The CLI identity and the user it maps to, created on first use as any CLI identity is.
 * `U` is the store's own user type: the db module returns `User`, a host store `User | null`.
 */
export async function requireCliUser<U>(
  users: CliUserStore<U>
): Promise<{ cliId: string; user: U }> {
  const cliId = requireCliUserId();
  return { cliId, user: await users.findOrCreateUserByPlatformIdentity('cli', cliId, cliId) };
}

/**
 * `requireCliUser` for commands that print their own failure and exit 1 (`archon ai`,
 * `archon auth github`): null after printing that there is no identity, in the wording
 * these commands have always used. Any other failure still throws.
 */
export async function cliUserOrReport<U>(
  users: CliUserStore<U>
): Promise<{ cliId: string; user: U } | null> {
  try {
    return await requireCliUser(users);
  } catch (error) {
    if (!(error instanceof CliIdentityMissingError)) throw error;
    console.error('Could not determine your CLI identity. Set ARCHON_USER_ID (or $USER).');
    return null;
  }
}

/** Who a CLI start runs as, in the kinds every surface uses. Not the actor of a run action. */
export type CliUser = Extract<RunActor, { kind: 'user' | 'unidentified' | 'unresolved' }>;

/** The CLI user's Archon id for attribution; undefined when absent or not looked up. */
export function cliUserIdOf(user: CliUser): string | undefined {
  return user.kind === 'user' ? user.userId : undefined;
}

/**
 * The acting CLI user; `unidentified` when `ARCHON_USER_ID`/`$USER` is unset or `lookup`
 * finds no user. A start passes a lookup that creates the user; a read passes one that
 * never writes.
 */
export async function resolveCliUser(
  lookup: (cliId: string) => Promise<{ id: string } | null>
): Promise<CliUser> {
  const cliId = resolveCliUserId();
  if (!cliId) return { kind: 'unidentified' };
  try {
    const user = await lookup(cliId);
    return user ? { kind: 'user', userId: user.id } : { kind: 'unidentified' };
  } catch (error) {
    // Warnings print to the caller's stderr by default, so the cause needs --verbose.
    const log = createLogger('cli.user');
    log.warn('cli.user_identity_resolve_failed');
    log.debug({ err: error as Error, cliId }, 'cli.user_identity_resolve_failure_cause');
    return { kind: 'unresolved', error: error as Error };
  }
}
