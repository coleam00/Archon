/**
 * Codex's native login check: the app-server answers it reads, and the credential status
 * they give. `CodexProvider.checkCredential` runs the processes; this decides.
 */
import { z } from 'zod';
import type { CredentialStatus } from '@archon/provider-contract';
import type { GetAuthStatusResponse } from './protocol/GetAuthStatusResponse';
import type { GetAccountResponse } from './protocol/v2/GetAccountResponse';

/**
 * The `account/read` fields the login check decides on. The account's own fields (type,
 * plan, email) are left unvalidated, so a Codex that adds an account type, a plan or a
 * field still reads as logged in.
 */
export const accountResponseSchema = z.object({
  account: z.object({}).nullable(),
  requiresOpenaiAuth: z.boolean(),
}) satisfies z.ZodType<Pick<GetAccountResponse, 'requiresOpenaiAuth'>>;

export type NativeAccount = z.infer<typeof accountResponseSchema>;

/**
 * The `getAuthStatus` field that tells a stored login from none. Any string is a stored
 * login, so an auth mode a newer Codex adds still reads as one.
 */
const authStatusResponseSchema = z.object({
  authMethod: z.string().nullable(),
}) satisfies z.ZodType<Record<keyof Pick<GetAuthStatusResponse, 'authMethod'>, string | null>>;

/** The credential status one app-server process's answers give. */
export function nativeAccountStatus(
  account: NativeAccount | undefined,
  authStatus: unknown
): CredentialStatus {
  if (!account) {
    return {
      state: 'check_failed',
      source: 'native',
      evidence: 'Codex account/read returned an invalid protocol response.',
    };
  }
  if (account.account !== null) return { state: 'usable', source: 'native' };
  // A model provider configured in Codex that needs no OpenAI login authenticates on its
  // own terms, which account/read does not report.
  if (!account.requiresOpenaiAuth) return { state: 'not_checked', source: 'native' };
  const stored = authStatusResponseSchema.safeParse(authStatus);
  if (!stored.success) {
    return {
      state: 'check_failed',
      source: 'native',
      evidence: 'Codex getAuthStatus returned an invalid protocol response.',
    };
  }
  if (stored.data.authMethod === null) return { state: 'not_connected', source: 'native' };
  return {
    state: 'unusable',
    source: 'native',
    evidence:
      'Codex holds a login that could not be used or refreshed. Run `codex login` to log in again.',
  };
}
