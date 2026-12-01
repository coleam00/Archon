/**
 * Store a Claude Code setup token (`claude setup-token`) as an Archon user's Anthropic
 * subscription. Its own module, reached through the `@archon/core/credentials/setup-token`
 * subpath, because the `archon ai login --token` command is its only caller.
 */
import { createLogger } from '@archon/paths';
import { InvalidProviderKeyError, type PersistProviderOAuthResult } from './connect-service';
import { longLivedAccessToken } from './subscription-oauth';
import { saveUserProviderKey } from '../db/user-provider-key-store';

let cachedLog: ReturnType<typeof createLogger> | undefined;
function getLog(): ReturnType<typeof createLogger> {
  if (!cachedLog) cachedLog = createLogger('credentials.connect');
  return cachedLog;
}

/**
 * Store the token as the user's Anthropic subscription, replacing any stored Anthropic
 * credential. The caller says what the secret is; its text is never inspected to guess its
 * kind. Throws {@link InvalidProviderKeyError} before any write when the token is blank.
 * The token is encrypted inside the store and never logged.
 */
export async function persistAnthropicSetupToken(
  userId: string,
  token: string
): Promise<PersistProviderOAuthResult> {
  const access = token.trim();
  if (!access) throw new InvalidProviderKeyError('Setup token must not be empty.');
  await saveUserProviderKey({
    userId,
    provider: 'anthropic',
    kind: 'oauth',
    oauthCreds: longLivedAccessToken(access),
    label: 'setup token',
  });
  getLog().info({ userId, provider: 'anthropic' }, 'provider_setup_token.persisted');
  return { provider: 'anthropic', kind: 'oauth' };
}
