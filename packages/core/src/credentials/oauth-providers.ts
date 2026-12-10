import { anthropicOAuthProvider } from './anthropic-oauth';
import { githubCopilotOAuthProvider } from './github-copilot-oauth';
import { openaiOAuthProvider } from './openai-oauth';
import { normalizeCredentialVendor } from './delivery';
import type { OAuthProviderInterface } from './subscription-oauth';

// A Map, not an object: a lookup must not find inherited names such as `constructor`.
const SUBSCRIPTION_OAUTH: ReadonlyMap<string, OAuthProviderInterface> = new Map([
  ['anthropic', anthropicOAuthProvider],
  ['github-copilot', githubCopilotOAuthProvider],
  ['openai', openaiOAuthProvider],
]);

export const SUBSCRIPTION_PROVIDERS: ReadonlySet<string> = new Set(SUBSCRIPTION_OAUTH.keys());

export function subscriptionOAuthProviderFor(provider: string): OAuthProviderInterface | undefined {
  return SUBSCRIPTION_OAUTH.get(normalizeCredentialVendor(provider));
}
