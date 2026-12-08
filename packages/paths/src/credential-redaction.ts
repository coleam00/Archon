/**
 * The one owner of what counts as a secret in text Archon writes or captures: log lines,
 * a subprocess's stdout, stderr and errors, provider evidence, git and forge failures.
 *
 * A value is secret when any of these hold:
 * - a caller passes it for one redaction (a subprocess's own env, a run's protected values);
 * - it was registered with `registerSecret` when Archon minted or selected it;
 * - it is the value of a secret-named key in this process's env, read at redaction time, so
 *   an env token (GH_TOKEN, GITHUB_TOKEN, GITLAB_TOKEN, GITEA_TOKEN, ...) is covered from the
 *   moment it is in the env, whichever code loaded it.
 *
 * URL userinfo is masked structurally by `maskRemoteCredentials*` in `./git-remote`.
 */

const CREDENTIAL_ENV_KEY_SUFFIX = /(?:TOKEN|KEY|SECRET|PASSWORD)$/i;
const CREDENTIAL_ENV_KEYS = new Set(['DATABASE_URL']);
const REDACTED = '[REDACTED]';

/**
 * Process-wide values are applied to every log line, so a short one such as `1` or `true`
 * would rewrite unrelated text and could break the JSON line. No token is this short.
 * Values a caller passes for one redaction keep any length.
 */
const MIN_PROCESS_SECRET_LENGTH = 8;

/**
 * Registered values are never evicted: a token can appear in output for as long as anything
 * holds it, and dropping one early would unmask it. Growth is one entry per minted or
 * resolved token, deduplicated. Measured at 5000 entries, the `replaceAll` loop below costs
 * about 0.17 ms on a 500-byte line, less than one combined alternation regex.
 */
const registeredSecrets = new Set<string>();

/** Mask `value` everywhere this process writes or captures text, from now on. */
export function registerSecret(value: string): void {
  if (value.length >= MIN_PROCESS_SECRET_LENGTH) registeredSecrets.add(value);
}

function isCredentialEnvKey(key: string, protectedEnvKeys: ReadonlySet<string>): boolean {
  return (
    protectedEnvKeys.has(key) || CREDENTIAL_ENV_KEYS.has(key) || CREDENTIAL_ENV_KEY_SUFFIX.test(key)
  );
}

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
    value && isCredentialEnvKey(key, explicitlyProtected) ? [value] : []
  );
  return [...new Set([...values, ...(protectedCredentialValues ?? [])])]
    .filter(value => value.length > 0)
    .sort((a, b) => b.length - a.length);
}

const NO_PROTECTED_KEYS: ReadonlySet<string> = new Set();

/** Registered values plus this process's secret-named env values, at call time. */
function processSecretValues(): string[] {
  const values = new Set(registeredSecrets);
  for (const [key, value] of Object.entries(process.env)) {
    if (
      value &&
      value.length >= MIN_PROCESS_SECRET_LENGTH &&
      isCredentialEnvKey(key, NO_PROTECTED_KEYS)
    )
      values.add(value);
  }
  return [...values];
}

/**
 * A GitHub App installation token, matched by GitHub's documented `ghs_` prefix. In the
 * server process registration at mint covers these. A run hosted by a CLI process
 * (`archon workflow run`, a detached run) cannot: its `gh` shim fetches a fresh token from
 * the server's `/internal/git-credential` endpoint, so the token is minted in another
 * process and reaches this one only in the output it then redacts.
 */
const GITHUB_INSTALLATION_TOKEN = /\bghs_[A-Za-z0-9]{20,}/g;

/**
 * `input` with every secret replaced by `[REDACTED]`: the per-call `credentialValues`, every
 * registered value, every secret-named env value of this process, and any GitHub App
 * installation token. A value is also matched in its JSON-escaped form, so text that is
 * already serialized (a log line, a JSON payload) is masked too.
 */
export function redactCredentialValues(
  input: string,
  credentialValues: readonly string[] = []
): string {
  const values = [...new Set([...credentialValues, ...processSecretValues()])]
    .filter(value => value.length > 0)
    .sort((a, b) => b.length - a.length);
  let result = input;
  for (const value of values) {
    result = result.replaceAll(value, REDACTED);
    const escaped = JSON.stringify(value).slice(1, -1);
    if (escaped !== value) result = result.replaceAll(escaped, REDACTED);
  }
  return result.replace(GITHUB_INSTALLATION_TOKEN, REDACTED);
}
