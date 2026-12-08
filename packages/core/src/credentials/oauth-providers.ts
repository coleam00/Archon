import { anthropicOAuthProvider } from './anthropic-oauth';
import { githubCopilotOAuthProvider } from './github-copilot-oauth';
import { openaiOAuthProvider } from './openai-oauth';
import { normalizeCredentialVendor } from './delivery';
import type { OAuthProviderInterface } from './subscription-oauth';

const SUBSCRIPTION_OAUTH: Readonly<Record<string, OAuthProviderInterface>> = {
  anthropic: anthropicOAuthProvider,
  'github-copilot': githubCopilotOAuthProvider,
  openai: openaiOAuthProvider,
};

export const SUBSCRIPTION_PROVIDERS: ReadonlySet<string> = new Set(Object.keys(SUBSCRIPTION_OAUTH));

export function subscriptionOAuthProviderFor(provider: string): OAuthProviderInterface | undefined {
  return SUBSCRIPTION_OAUTH[normalizeCredentialVendor(provider)];
}
