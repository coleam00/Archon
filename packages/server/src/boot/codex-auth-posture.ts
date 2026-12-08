import { hasInstallCredentialEnv } from '@archon/provider-contract';
import { descriptor as codexDescriptor } from '@archon/providers/codex/descriptor';
import { CODEX_SETUP_ENV, readCodexSetupEnv } from '@archon/providers/codex/setup-env';

const codexSpec = codexDescriptor.credentials.specs[0];
const CODEX_SETUP_PAIR = [CODEX_SETUP_ENV.idToken, CODEX_SETUP_ENV.accessToken];

/** What the boot check accepts for Codex, named in its log fields and hint. */
export const CODEX_BOOT_CHECKED = [...(codexSpec.envVars ?? []), CODEX_SETUP_PAIR.join(' + ')];

/**
 * Whether the install has Codex credentials for the boot credential check: an env
 * name Codex reads, or the setup token pair, read through the same names as
 * `setup-auth`.
 */
export function hasCodexBootAuth(env: NodeJS.ProcessEnv): boolean {
  const values = readCodexSetupEnv(env);
  return hasInstallCredentialEnv(codexSpec, env) || Boolean(values.idToken && values.accessToken);
}
