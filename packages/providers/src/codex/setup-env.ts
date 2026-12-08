/**
 * Archon's own Codex setup variables.
 *
 * `archon setup` copies a Codex login into these variables, and the Docker
 * entrypoint (`setup-auth`) writes them back out as `~/.codex/auth.json`. They
 * carry an `ARCHON_` prefix because Archon passes its environment to the Codex
 * child, and Codex reads its own `CODEX_*` names (`CODEX_ACCESS_TOKEN` is an auth
 * input). A setup value under a Codex-native name would override the user's
 * own Codex login on every run. Per-run credential delivery is different: a
 * connected credential deliberately uses `CODEX_API_KEY` (see
 * `CODEX_CREDENTIAL_ENV`).
 */
export const CODEX_SETUP_ENV = {
  idToken: 'ARCHON_CODEX_ID_TOKEN',
  accessToken: 'ARCHON_CODEX_ACCESS_TOKEN',
  refreshToken: 'ARCHON_CODEX_REFRESH_TOKEN',
  accountId: 'ARCHON_CODEX_ACCOUNT_ID',
} as const;

type CodexSetupField = keyof typeof CODEX_SETUP_ENV;
const FIELDS = Object.keys(CODEX_SETUP_ENV) as CodexSetupField[];

export type CodexSetupValues = Partial<Record<CodexSetupField, string>>;

/** Read the setup variables that have a non-empty value. */
export function readCodexSetupEnv(env: Record<string, string | undefined>): CodexSetupValues {
  const values: CodexSetupValues = {};
  for (const field of FIELDS) {
    const value = env[CODEX_SETUP_ENV[field]];
    if (value) values[field] = value;
  }
  return values;
}
