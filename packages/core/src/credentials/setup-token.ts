/**
 * Store a Claude Code setup token (`claude setup-token`) as an Archon user's Anthropic
 * subscription. Its own module, reached through the `@archon/core/credentials/setup-token`
 * subpath, because the `archon ai login --token` command is its only caller.
 */
import { tmpdir } from 'node:os';
import { createLogger } from '@archon/paths';
import { redactCredentialValues } from '@archon/paths/credential-redaction';
import type { ProviderFailureClass } from '@archon/provider-contract';
import { InvalidProviderKeyError, type PersistProviderOAuthResult } from './connect-service';
import { longLivedAccessToken } from './subscription-oauth';
import { saveUserProviderKey } from '../db/user-provider-key-store';
import { getAgentProvider } from '../services/provider-admission';

let cachedLog: ReturnType<typeof createLogger> | undefined;
function getLog(): ReturnType<typeof createLogger> {
  if (!cachedLog) cachedLog = createLogger('credentials.connect');
  return cachedLog;
}

/** The token reached the account: the turn ran, or the account's usage limit stopped it. */
const ACCEPTED_FAILURES: ReadonlySet<ProviderFailureClass> = new Set([
  'quota_exhausted',
  'rate_limited',
]);

/**
 * Store the token as the user's Anthropic subscription, replacing any stored Anthropic
 * credential. The caller says what the secret is; its text is never inspected to guess its
 * kind. Before storing, one minimal Claude turn runs on the token, delivered as a run
 * delivers it, so Claude Code's own login decides whether Anthropic accepts it. Throws
 * {@link InvalidProviderKeyError}, writing nothing, when the token is blank or Anthropic
 * rejects it; throws a plain error, writing nothing, when the check cannot decide. Later
 * revocation is not checked again: it fails the first Claude node as `auth`. The token is
 * encrypted inside the store and never logged.
 */
export async function persistAnthropicSetupToken(
  userId: string,
  token: string
): Promise<PersistProviderOAuthResult> {
  const access = token.trim();
  if (!access) throw new InvalidProviderKeyError('Setup token must not be empty.');
  await assertAnthropicAcceptsToken(access);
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

async function assertAnthropicAcceptsToken(access: string): Promise<void> {
  let failure: { class: ProviderFailureClass; evidence: string } | undefined;
  let settled = false;
  try {
    const turn = getAgentProvider('claude').sendQuery('Reply with OK.', tmpdir(), undefined, {
      env: { CLAUDE_CODE_OAUTH_TOKEN: access },
      userCredentialEnvKeys: ['CLAUDE_CODE_OAUTH_TOKEN'],
      model: 'haiku',
      nodeConfig: { allowed_tools: [] },
    });
    for await (const chunk of turn) {
      if (chunk.type !== 'result') continue;
      settled = true;
      failure = chunk.failure;
    }
  } catch (error) {
    throw new Error(
      `Could not check the setup token with Anthropic: ${redactCredentialValues(
        error instanceof Error ? error.message : String(error),
        [access]
      )}. Nothing was stored.`
    );
  }
  if (!settled) {
    throw new Error(
      'Could not check the setup token with Anthropic: the turn did not finish. Nothing was stored.'
    );
  }
  if (!failure || ACCEPTED_FAILURES.has(failure.class)) return;
  const evidence = redactCredentialValues(failure.evidence, [access]);
  if (failure.class === 'auth') {
    throw new InvalidProviderKeyError(
      `Anthropic rejected the setup token (${evidence}). Nothing was stored.`
    );
  }
  throw new Error(
    `Could not check the setup token with Anthropic (${failure.class}: ${evidence}). Nothing was stored.`
  );
}
