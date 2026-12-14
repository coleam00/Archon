import type { components } from './api.generated';
import { withBasePath } from '@/lib/base-path';
import { useEntity, type EntityView } from '@/experiments/console/store/cache';

type AuthStatus = components['schemas']['AuthStatusResponse'];

/** The console store key auth status is cached under. */
export const AUTH_STATUS_KEY = 'auth-status';

export async function getAuthStatus(): Promise<AuthStatus> {
  const response = await fetch(withBasePath('/api/auth/status'));
  if (!response.ok) {
    throw new Error(`Could not check authentication (HTTP ${String(response.status)}).`);
  }
  return response.json() as Promise<AuthStatus>;
}

/**
 * Whether web auth is on. A successful read is reused until the page reloads, since the
 * answer changes only when the server restarts. A failed read has no timed retry: `refetch`
 * or the next mount reads again.
 */
export function useAuthStatus(): EntityView<AuthStatus> {
  return useEntity(AUTH_STATUS_KEY, getAuthStatus);
}
