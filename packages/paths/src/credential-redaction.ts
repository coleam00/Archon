/**
 * The one owner of what counts as a secret in text Archon writes or captures: log lines,
 * a subprocess's stdout, stderr and errors, provider evidence, git and forge failures.
 *
 * A value is secret when any of these hold:
 * - a caller passes it for one redaction (a subprocess's own env, a run's protected values);
 * - it was registered with `registerSecret` when Archon minted or selected it, or read it from
 *   a credential store;
 * - in text Archon shows or logs, it is the value of a secret-named key in this process's
 *   env, read at redaction time, so an env token (GH_TOKEN, GITHUB_TOKEN, GITLAB_TOKEN,
 *   GITEA_TOKEN, ...) is covered from the moment it is in the env, whichever code loaded it.
 *   A workflow input (`INPUTS_*`) is not secret-named, whatever its name ends in.
 *
 * Child output Archon parses (a forge plugin's reply) goes through `redactKnownSecrets`, which
 * leaves out the env scan: there a false positive corrupts the data rather than a display.
 *
 * URL userinfo is masked structurally by `maskRemoteCredentials*` in `./git-remote`; text
 * shown to an operator gets both through `redactCredentialText`, and log lines get both
 * through `redactLogLine`.
 *
 * Text anyone may read also loses a key Archon does not know when it has a vendor's published
 * format: a comment the GitHub adapter posts through `redactPublicText`, and the text of a
 * forge write, which a workflow means to publish as written, through `redactAuthoredText`.
 */

import { maskRemoteCredentialsInText, mayHoldRemoteCredential } from './git-remote';
import { AFTER_ESCAPE } from './regexp';

const CREDENTIAL_ENV_KEY_SUFFIX = /(?:TOKEN|KEY|SECRET|PASSWORD|CREDENTIAL)$/i;
/** Holds `Name: value` lines Claude Code sends, any of which can authenticate it to a gateway. */
const HEADER_LINES_ENV_KEY = 'ANTHROPIC_CUSTOM_HEADERS';
const CREDENTIAL_ENV_KEYS = new Set([
  'DATABASE_URL',
  'AWS_BEARER_TOKEN_BEDROCK',
  HEADER_LINES_ENV_KEY,
]);

/**
 * The env-key prefix a workflow input is delivered under. It lives here because the redactor
 * must recognise it, and `@archon/workflows` can import from this package, not the reverse.
 */
export const INPUT_ENV_PREFIX = 'INPUTS_';

const REDACTED = '[REDACTED]';

/**
 * The shortest value that is secret by where it came from rather than by its key's name. A
 * registered token is never shorter, and a short value would rewrite unrelated text
 * everywhere. The logger applies the same floor to env values, so a short value such as `1` or
 * `true` does not rewrite every log line; text redaction masks every nonempty secret-named env
 * value.
 */
export const MIN_PROCESS_SECRET_LENGTH = 8;

/**
 * Registered values are never evicted: a token can appear in output for as long as anything
 * holds it, and dropping one early would unmask it. Growth is one entry per token minted,
 * resolved or read from a credential store, deduplicated. Measured at 5000 entries, the
 * `replaceAll` loop below costs about 0.17 ms on a 500-byte line, less than one combined
 * alternation regex.
 */
const registeredSecrets = new Set<string>();

/**
 * Mask `value` everywhere this process writes or captures text, from now on. A new GitHub
 * token source also gets a case in `packages/server/src/token-hygiene.test.ts` (or the CLI's),
 * which proves its path prints nothing of it.
 */
export function registerSecret(value: string): void {
  if (value.length >= MIN_PROCESS_SECRET_LENGTH) registeredSecrets.add(value);
}

/**
 * Workflow inputs skip the name rule: they are run parameters, stored in plain text in the
 * run's metadata and substituted into prompts, so masking one hides evidence and protects
 * nothing. A real secret is masked by where it comes from, also under an input's key.
 */
function isCredentialEnvKey(key: string, protectedEnvKeys: ReadonlySet<string>): boolean {
  return (
    protectedEnvKeys.has(key) ||
    CREDENTIAL_ENV_KEYS.has(key) ||
    (!key.startsWith(INPUT_ENV_PREFIX) && CREDENTIAL_ENV_KEY_SUFFIX.test(key))
  );
}

/**
 * The secrets the credential `value` of env `key` carries: the value, and for header lines also
 * each header's own value, with and without its auth scheme (`Bearer`), since a gateway echoes
 * the header it was sent and not the variable. Which header authenticates is not knowable here,
 * so each counts, down to the length floor.
 */
function secretsIn(key: string, value: string): string[] {
  if (key !== HEADER_LINES_ENV_KEY) return [value];
  const headerValues = value.split('\n').map(line => line.slice(line.indexOf(':') + 1).trim());
  return [
    value,
    ...headerValues
      .flatMap(header => [header, header.replace(/^\S+\s+/, '')])
      .filter(secret => secret.length >= MIN_PROCESS_SECRET_LENGTH),
  ];
}

/**
 * The credential values in `env`: secret-named keys (never a workflow input's `INPUTS_*`),
 * the names in `CREDENTIAL_ENV_KEYS`, and any key in `protectedEnvKeys`, plus
 * `protectedCredentialValues` the caller knows by provenance. Longest first, so a value that
 * contains another is replaced whole.
 */
export function collectCredentialValues(
  env: Readonly<Record<string, string | undefined>>,
  protectedEnvKeys?: readonly string[],
  protectedCredentialValues?: readonly string[]
): string[] {
  const explicitlyProtected = new Set(protectedEnvKeys);
  const values = Object.entries(env).flatMap(([key, value]) =>
    value && isCredentialEnvKey(key, explicitlyProtected) ? secretsIn(key, value) : []
  );
  return [...new Set([...values, ...(protectedCredentialValues ?? [])])]
    .filter(value => value.length > 0)
    .sort((a, b) => b.length - a.length);
}

const NO_PROTECTED_KEYS: ReadonlySet<string> = new Set();

/**
 * The secrets known by provenance: the caller's `extra` values and every registered value.
 * The process-env scan is added on top by `secretValues`, never here.
 */
function knownSecrets(extra: readonly string[]): Set<string> {
  return new Set([...extra, ...registeredSecrets]);
}

/** Nonempty values, longest first, so a value that contains another is replaced whole. */
function longestFirst(values: Iterable<string>): string[] {
  return [...values].filter(value => value.length > 0).sort((a, b) => b.length - a.length);
}

/**
 * The known secrets plus this process's secret-named env values of at least `minEnvLength`
 * characters, read at call time.
 */
function secretValues(extra: readonly string[], minEnvLength: number): string[] {
  const values = knownSecrets(extra);
  for (const [key, value] of Object.entries(process.env)) {
    if (value && value.length >= minEnvLength && isCredentialEnvKey(key, NO_PROTECTED_KEYS))
      for (const secret of secretsIn(key, value)) values.add(secret);
  }
  return longestFirst(values);
}

/**
 * A GitHub App installation token, matched by GitHub's documented `ghs_` prefix. In the
 * server process registration at mint covers these. A run hosted by a CLI process
 * (`archon workflow run`, a detached run) cannot: its `gh` shim fetches a fresh token from
 * another process's git credential source, so the token is minted in that process and
 * reaches this one only in the output it then redacts. Since October 2026 the token is
 * `ghs_<app id>_<JWT>`, so `_`, `-` and `.` belong to it; a final `.` ends the sentence.
 */
const GITHUB_INSTALLATION_TOKEN = /\bghs_[A-Za-z0-9._-]{5,}[A-Za-z0-9_-]/g;

/**
 * Prefixes whose key goes on with letters and digits. Each is one the vendor's own docs or a
 * secret scanner's rules name; the test table says whose it is. The tail starts with 20 characters
 * without `_` or `-`, or with a UUID, so a snake_case name or a branch stays readable.
 */
const PLAIN_KEY_PREFIXES = [
  ...['aat_', 'abl_', 'admin_', 'ag_', 'aism_', 'aki-', 'api_org_', 'ar_', 'arm_', 'aug_cli_'],
  ...['aug_mcp_live_', 'bc_', 'cb_', 'cfat_', 'cfk_', 'cfut_', 'cm-', 'csk-', 'dh_live_'],
  ...['dh_test_', 'ewk-', 'fb_', 'fb_api_', 'flash-plan-', 'flp_', 'fpk_', 'fw_', 'gak_', 'gm-'],
  ...['gn_', 'grid_at_', 'grid_rt_', 'gsk_', 'gw_', 'hf_', 'ia-', 'ifu_', 'imp-rt-', 'inf_scim_'],
  ...['jg-', 'kapp_at_', 'kapp_rt_', 'kl-', 'kn-', 'lk_', 'llmgmk_', 'llmgtwy_', 'llmtr-'],
  ...['luna-plan-', 'mg-live-', 'mg_', 'mgmt-eden-', 'mk_', 'ms-', 'msk_live_', 'mt-', 'munitoai_'],
  ...['napi_', 'nco_', 'nk_', 'nsk_live_', 'nt_live_', 'op-', 'op-mak-', 'or_ingest_', 'phak_'],
  ...['phk_', 'pplx-', 'prlc_', 'pt_live_', 'rc_live_', 'rcai-', 'rlk-', 'rt_'],
  ...['salad_cloud_user_', 'sb_live_', 'sbc_', 'sbk_', 'skr_', 'tf_', 'tk-live-', 'tk-test-'],
  ...['tk_', 'tn_', 'tp-', 'ttp-', 'uat_', 'up_', 'vca_', 'vci_', 'vck_', 'vcp_', 'vcr_'],
  ...['wandb_v1_', 'ws-', 'xai-', 'zgpu-api-', 'zgpu-sdk-', 'zgsk_', 'znf_'],
];

/**
 * The formats vendors publish for their keys, for text anyone may read. A key is matched by its
 * prefix and at least 20 characters after it: enough to leave names and a vendor's own
 * `sk-proj-****WXYZ` alone, and to catch a key cut short at the end of a long error.
 */
const PUBLISHED_KEY_FORMATS = [
  `(?:${PLAIN_KEY_PREFIXES.join('|')})(?:[A-Za-z0-9]{20}|[a-f0-9]{8}-[a-f0-9]{4}-)[\\w-]*`,
  // `sk-`, OpenAI's prefix, which most vendors and gateways took over with a label of their own:
  // `sk-ant-api03-`, `sk-proj-`, `sk-or-v1-`. A capital or a digit tells a key from a slug.
  String.raw`sk-(?:[A-Za-z0-9]{20,}|(?=[\w-]{0,40}[A-Z\d])[\w-]{24,})`,
  // `sk_`, with labels before the key: Novita, Inference.net (`inf_sk_`), Augure (`aug_sk_live_`).
  String.raw`sk_(?:[a-z0-9]{1,14}_){0,2}[A-Za-z0-9]{20,}[\w-]*`,
  // Keys that may hold `_` or `-` anywhere: Nvidia, Together, Venice, and MegaNova and others.
  String.raw`(?:nvapi-|tg[po]_v1_|VENICE[_-](?:INFERENCE|ADMIN)[_-]KEY[_-])[\w-]{20,}`,
  String.raw`ak_(?=[\w-]{0,40}[A-Z\d])[\w-]{20,}`,
  // Requesty: base64 after its own prefix.
  String.raw`rqsty-sk-[A-Za-z0-9+/]{20,}=*`,
  // Chutes, Meta and Baseten: parts joined by `.` or `_`.
  String.raw`cpk_[\w.]{19,}\w`,
  String.raw`LLM_\d{10,}_[\w-]{10,}`,
  String.raw`b10_[A-Za-z0-9]{8}\.[A-Za-z0-9]{12,}`,
  // Amazon Bedrock, long and short term.
  String.raw`(?:ABSK|bedrock-api-key-)[A-Za-z0-9+/=]{20,}`,
  // Databricks and DigitalOcean: hexadecimal.
  String.raw`dapi[a-f0-9]{20,}(?:-\d)?`,
  String.raw`do[opr]_v1_[a-f0-9]{20,}`,
  // A JWT, which Codex's ChatGPT login is.
  String.raw`eyJ[\w-]{10,}\.eyJ[\w-]{10,}\.[\w-]{20,}`,
  // GitHub: personal, OAuth, installation, user and refresh tokens.
  String.raw`gh[oprsu]_[\w.-]{20,}[\w-]`,
  String.raw`github_pat_\w{20,}`,
  // GitLab: personal, deploy, OAuth, CI job, trigger and runner tokens.
  String.raw`gl(?:pat|dt|oas|cbt|ptt|rt)-[\w.-]{19,}[\w-]`,
  // Slack: bot, user, app-level, workflow and rotated tokens.
  String.raw`(?:xoxe\.)?(?:xox[a-z]|xapp|xwfp)-[A-Za-z0-9-]{20,}`,
  // Google API keys, older and newer.
  String.raw`(?:AIza|AQ\.)[\w-]{20,}`,
  // AWS access key ids, long-term and temporary.
  String.raw`A[KS]IA[A-Z0-9]{16}(?![A-Za-z0-9])`,
];

/** A PEM private key block, its lines apart by real or escaped newlines, also cut before its end. */
const PRIVATE_KEY_BLOCK = (() => {
  const newline = String.raw`(?:\s|\\+[nr])`;
  const label = '(?:[A-Z]+ )*PRIVATE KEY-----';
  const headers = String.raw`(?:${newline}+[\w-]+: [^\s\\]+)*`;
  const body = `(?:${newline}+[A-Za-z0-9+/=]{40,})+(?:${newline}+[A-Za-z0-9+/=]+)?`;
  return `-----BEGIN ${label}${headers}${body}(?:${newline}*-----END ${label})?`;
})();

const PUBLISHED_CREDENTIAL = new RegExp(
  `(?:(?<![A-Za-z0-9])|${AFTER_ESCAPE})(?:${[...PUBLISHED_KEY_FORMATS, PRIVATE_KEY_BLOCK].join('|')})`,
  'g'
);

function replaceSecrets(text: string, values: readonly string[]): string {
  let result = text;
  for (const value of values) {
    result = result.replaceAll(value, REDACTED);
    const escaped = JSON.stringify(value).slice(1, -1);
    if (escaped !== value) result = result.replaceAll(escaped, REDACTED);
  }
  return result.replace(GITHUB_INSTALLATION_TOKEN, REDACTED);
}

/**
 * `input` with every secret replaced by `[REDACTED]`: the per-call `credentialValues`, every
 * registered value, every nonempty secret-named env value of this process, and any GitHub
 * App installation token. A value is also matched in its JSON-escaped form, so text that is
 * already serialized (a JSON payload) is masked too.
 */
export function redactCredentialValues(
  input: string,
  credentialValues: readonly string[] = []
): string {
  return replaceSecrets(input, secretValues(credentialValues, 1));
}

/**
 * `input`, which Archon is about to parse, with only the secrets it knows by provenance
 * replaced by `[REDACTED]`: the per-call `values`, every registered value, and any GitHub App
 * installation token, each also in its JSON-escaped form. Unlike `redactCredentialValues` it
 * does not scan this process's env: a false positive here corrupts data, and a child that
 * never received this process's env cannot hold its values, so masking them would only
 * rewrite unrelated text, such as a branch name that contains the value of `SORT_KEY=main`.
 */
export function redactKnownSecrets(input: string, values: readonly string[] = []): string {
  return replaceSecrets(input, longestFirst(knownSecrets(values)));
}

/**
 * `text` as an operator may see it: remote addresses masked (also the secret parts of the
 * known `addresses` wherever they stand), then every secret `redactCredentialValues` knows.
 * Addresses are read first, on the original text: a secret replaced first can break a URL's
 * syntax (an env value equal to `https`) and hide its password from the mask.
 */
export function redactCredentialText(
  text: string,
  {
    addresses = [],
    values = [],
  }: { addresses?: readonly string[]; values?: readonly string[] } = {}
): string {
  return redactCredentialValues(maskRemoteCredentialsInText(text, addresses), values);
}

/**
 * `text` as anyone may read it, such as a comment on a GitHub thread: every secret
 * `redactCredentialValues` knows, then anything in a vendor's published key format. Archon does
 * not know every key: Claude Code and Codex keep their own login, and a gateway may repeat it.
 * Known values go first: one that holds a key and more must still match whole.
 */
export function redactPublicText(text: string): string {
  return redactCredentialValues(text).replace(PUBLISHED_CREDENTIAL, REDACTED);
}

/**
 * `text` a workflow means to publish on a forge, such as a pull request's description: every
 * secret `redactKnownSecrets` knows (the write's own token among them), then anything in a vendor's published key format. It leaves
 * out the env scan of `redactPublicText`: a workflow reads this text back as data, and a value
 * such as `SORT_KEY=main` must not rewrite it.
 */
export function redactAuthoredText(text: string): string {
  return redactKnownSecrets(text).replace(PUBLISHED_CREDENTIAL, REDACTED);
}

/** Characters JSON never escapes, so a run of them reads the same at every nesting level. */
const UNESCAPED_RUN = /[^"\\\u0000-\u001f]+/g;
const unescapedRuns = new Map<string, string>();

/** The longest run of `value` that JSON leaves as is; empty when every character is escaped. */
function unescapedRun(value: string): string {
  let run = unescapedRuns.get(value);
  if (run === undefined) {
    run = (value.match(UNESCAPED_RUN) ?? []).reduce((a, b) => (b.length > a.length ? b : a), '');
    unescapedRuns.set(value, run);
  }
  return run;
}

/** A JSON string literal, or a JSON number outside one. */
const JSON_TOKEN = /"(?:[^"\\]|\\.)*"|-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?/g;

/**
 * One serialized JSON log line with its secrets masked and its JSON kept valid. Each string
 * is decoded, gets the same remote-credential mask operator text gets
 * (`maskRemoteCredentialsInText`, before value replacement, as in `redactCredentialText`),
 * then its secret values replaced, and is encoded again only when it changed. A number that
 * is exactly a secret becomes the string `"[REDACTED]"`. Replacing in the raw line instead
 * could land inside a number or an escape sequence and break it. The URL mask over-masks as
 * it does for operator text: userinfo runs to the last `@`, a URL's `?query` becomes `?***`,
 * and `login@host: ` becomes `***@host: `.
 */
export function redactLogLine(line: string): string {
  const values = secretValues([], MIN_PROCESS_SECRET_LENGTH);
  // Most lines hold no secret. A value nested in a string, such as a JSON payload in a
  // message, is escaped once per level, but its longest run of characters JSON never escapes
  // survives every level, so a line without any such run cannot hold the value.
  const mayHoldSecret =
    line.search(GITHUB_INSTALLATION_TOKEN) >= 0 ||
    values.some(value => line.includes(unescapedRun(value)));
  // JSON never escapes a remote-credential trigger, so the raw line is enough for the cheap
  // pre-check before any token is decoded.
  if (!mayHoldSecret && !mayHoldRemoteCredential(line)) return line;
  return line.replace(JSON_TOKEN, token => {
    if (!token.startsWith('"')) return values.includes(token) ? `"${REDACTED}"` : token;
    const text = JSON.parse(token) as string;
    const masked = replaceSecrets(maskRemoteCredentialsInText(text), values);
    return masked === text ? token : JSON.stringify(masked);
  });
}
