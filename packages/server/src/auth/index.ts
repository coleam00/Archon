/**
 * Opt-in web authentication (Better Auth) barrel.
 *
 * See ./config for the opt-in gate + pure helpers and ./instance for the lazy
 * Better Auth singleton (`getAuth`), and ./mcp-oauth for whether `/mcp` offers OAuth
 * sign-in (`getMcpOAuth`).
 */
export {
  isWebAuthEnabled,
  assertWebAuthAtBoot,
  parseAllowedEmails,
  isEmailAllowed,
  getSignupMode,
  isApiGateEnabled,
  installHasDistinctUsers,
  isArchonOwnedAuthPath,
  MIN_BETTER_AUTH_SECRET_LENGTH,
} from './config';
export {
  getAuth,
  getMcpOAuth,
  verifyMcpAccessToken,
  webPersonOf,
  closeAuth,
  resetAuthForTest,
  type AuthInstance,
} from './instance';
export type { McpOAuth } from './mcp-oauth';
