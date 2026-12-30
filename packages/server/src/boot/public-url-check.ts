import { publicUrl } from '@archon/paths/public-url';

/**
 * Refuses a bad `ARCHON_PUBLIC_URL` before binding, rather than at the first run that links to
 * it or login that reads it. Also refuses the removed `BETTER_AUTH_URL`: Better Auth still
 * reads it from the environment on its own, so a leftover value would keep overriding the
 * login origin with no visible cause.
 */
export function assertPublicUrlAtBoot(): void {
  publicUrl();
  if (process.env.BETTER_AUTH_URL?.trim())
    throw new Error(
      'BETTER_AUTH_URL was removed: set ARCHON_PUBLIC_URL to the public URL instead, and unset BETTER_AUTH_URL'
    );
}
