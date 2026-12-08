/**
 * The one credential redactor for text Archon shows, logs or keys on: subprocess output,
 * provider evidence, error messages, OAuth session detail and forge cache keys. Callers pass
 * the credential values of the environment the text came from (usually `process.env`, or a
 * subprocess's own env), so a credential is removed even when it is echoed without its key.
 *
 * Two redactors with different rules drifted (#7152): one knew four env names, the other
 * missed URL userinfo. Every rule lives here so no surface sees less than another.
 */

const CREDENTIAL_ENV_KEY_SUFFIX = /(?:TOKEN|KEY|SECRET|PASSWORD)$/i;
const CREDENTIAL_ENV_KEYS = new Set(['DATABASE_URL']);

/**
 * The credential values in `env`: secret-named keys, `DATABASE_URL`, and any key in
 * `protectedEnvKeys`, plus `protectedCredentialValues` the caller knows by provenance.
 * Longest first, so a value that contains another is replaced whole.
 */
export function collectCredentialValues(
  env: Readonly<Record<string, string | undefined>>,
  protectedEnvKeys?: readonly string[],
  protectedCredentialValues?: readonly string[]
): string[] {
  const explicitlyProtected = new Set(protectedEnvKeys);
  const values = Object.entries(env).flatMap(([key, value]) =>
    value &&
    (explicitlyProtected.has(key) ||
      CREDENTIAL_ENV_KEYS.has(key) ||
      CREDENTIAL_ENV_KEY_SUFFIX.test(key))
      ? [value]
      : []
  );
  return [...new Set([...values, ...(protectedCredentialValues ?? [])])]
    .filter(value => value.length > 0)
    .sort((a, b) => b.length - a.length);
}

/**
 * A GitHub App installation token. The App-mode `gh` shim mints these inside the child
 * process, after the exact values above were collected, so they are matched by GitHub's
 * documented `ghs_` token prefix instead.
 */
const GITHUB_INSTALLATION_TOKEN = /\bghs_[A-Za-z0-9]{6,}/g;

/**
 * The userinfo (`user[:pass]`) of any `scheme://userinfo@host` URL. Clone URLs can embed a
 * token on any host (`oauth2:<token>@gitlab.example.com`, `<token>@gitea.example.com`, #1658),
 * and the username itself can be the token, so the whole userinfo goes while scheme and host
 * stay for debugging. It runs to the last `@` of the authority, since an email address is a
 * valid login (as `git-remote.ts` reads it), and never past `/`, `?`, `#`, a quote or
 * whitespace, so a URL without credentials, or one inside JSON, keeps its bytes.
 */
const URL_USERINFO = /([a-zA-Z][a-zA-Z0-9+.-]*:\/\/)[^/?#\s"'`]+@/g;

/**
 * `input` with every credential value and any URL userinfo replaced by `[REDACTED]`, and
 * nothing else changed. For a repository identifier kept as a key: a repository name is never
 * mistaken for a token, so a remote without credentials keeps its exact bytes.
 */
export function redactRemoteCredentials(
  input: string,
  credentialValues: readonly string[]
): string {
  let result = input;
  for (const value of credentialValues) {
    result = result.replaceAll(value, '[REDACTED]');
  }
  // A value already replaced inside userinfo is `[REDACTED]@`, which this pass rewrites to itself.
  return result.replace(URL_USERINFO, '$1[REDACTED]@');
}

/**
 * `input` with every credential value, any URL userinfo, and any GitHub App installation token
 * replaced by `[REDACTED]`. Text with nothing to redact comes back unchanged.
 */
export function redactCredentialValues(input: string, credentialValues: readonly string[]): string {
  return redactRemoteCredentials(input, credentialValues).replace(
    GITHUB_INSTALLATION_TOKEN,
    '[REDACTED]'
  );
}
