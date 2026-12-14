/**
 * Boot-time check for the per-user AI-provider credential vault.
 *
 * Per-user provider credentials are always active. The vault's encryption key is
 * auto-provisioned: `getEncryptionKey()` creates a local key (`~/.archon/credential-key`,
 * 0600) on first use when `TOKEN_ENCRYPTION_KEY` is not set. The explicit env var still
 * wins where operators set one (managed VPS / multi-user deployments). See
 * `token-crypto.ts` for the three-tier resolver chain.
 *
 * Note: this is independent of the per-user GitHub gate
 * (`packages/core/src/github-auth/config.ts`), which still requires both
 * `GITHUB_APP_ID` and `TOKEN_ENCRYPTION_KEY`.
 */
import { getEncryptionKey } from '../utils/token-crypto';

/**
 * Fail fast at server boot: the encryption key must be resolvable and well-formed.
 * With the auto-key, `getEncryptionKey()` reads or generates the local key — so this
 * also warms the vault at boot. Throws only when `TOKEN_ENCRYPTION_KEY` is set but
 * malformed (a misconfigured deployment), never on a fresh solo install.
 */
export function assertProviderKeysKeyAtBoot(env: NodeJS.ProcessEnv = process.env): void {
  getEncryptionKey(env);
}
