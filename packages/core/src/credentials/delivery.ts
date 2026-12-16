/**
 * Per-user AI-provider credential delivery map (Phase 2, vendor-canonical
 * since #1955).
 *
 * Pure functions that say how a user's decrypted credentials reach a provider.
 * {@link deliverUserCredentials} is the one answer workflow nodes, chat turns and
 * title calls share. Claude and Codex read their credentials from env, which their
 * CLIs need ({@link deliverCredential}). Pi receives its credentials as request data
 * (`SendQueryOptions.userCredentials`) and authenticates from them in memory: they are
 * never written to disk and never placed in Pi's environment. Either way a credential
 * reaches only the requests of a provider that consumes it, never a shared env.
 *
 * Credential ids are upstream-vendor keyed (`anthropic`, `openai`,
 * `github-copilot`, plus the Pi backend ids) — NOT agent ids: one credential
 * can serve multiple agents (an `anthropic` key powers Claude Code, Pi's
 * anthropic backend). Legacy agent-keyed ids (`claude`/`codex`/
 * `copilot`) are normalized via {@link normalizeCredentialVendor}; stored rows
 * are migrated at startup (see migrations/000_combined.sql + the SQLite
 * adapter's migrateColumns).
 *
 * The connectable Pi backends come from the generated `PI_PROVIDER_ENV_VARS`
 * (@archon/providers, regenerated from the installed pi-ai SDK —
 * `bun run check:pi-vendor-map` guards drift).
 */
import {
  consumesStoredCredential,
  userCredentialSecretValues,
  type UserCredential,
  type UserCredentialDelivery,
} from '@archon/provider-contract';
import {
  CODEX_CREDENTIAL_ENV,
  PI_PROVIDER_ENV_VARS,
  PI_AMBIENT_VENDORS,
  getRegistration,
  normalizeCredentialVendor,
} from '@archon/providers';
import { descriptor as piDescriptor } from '@archon/providers/pi/descriptor';

export { LEGACY_VENDOR_ALIASES, normalizeCredentialVendor } from '@archon/providers';

/** Vendor-specific JSON blob, stored encrypted and refreshed by core's OAuth flows. */
export type OAuthCredentials = Record<string, unknown>;

/**
 * A decrypted user credential ready to be delivered to a provider. For API
 * keys the secret is a plain bearer string; for OAuth subscriptions the
 * `oauthApiKey` is a usable bearer derived by core's subscription flow (with
 * `rawCreds` preserved so refresh-on-rotation can re-save).
 */
export type ResolvedCredential =
  | { kind: 'api_key'; apiKey: string }
  | { kind: 'oauth'; oauthApiKey: string; rawCreds: OAuthCredentials };

export interface DeliveryResult {
  env: Record<string, string>;
}

/**
 * The set of vendor ids the delivery map can turn into env — i.e. the
 * connectable catalog. Derived from the generated Pi backend map (which
 * already includes `anthropic`, `openai`, and `github-copilot`); ambient
 * vendors (AWS Bedrock, Vertex ADC) are detection-only and excluded. Used at
 * connect time to fail fast on typos before encrypting and persisting a key
 * we could never deliver. Legacy agent-keyed ids are accepted via
 * {@link normalizeCredentialVendor}, not listed here.
 */
export const KNOWN_VENDORS: ReadonlySet<string> = new Set<string>(
  // Every key-vendor in the generated map is deliverable. Ambient-ONLY vendors
  // (amazon-bedrock) are absent from the env map by construction; google-vertex
  // appears in both (API key OR ambient ADC) and stays connectable.
  Object.keys(PI_PROVIDER_ENV_VARS)
);

/**
 * Translate `(provider, credential)` → the env Claude's and Codex's CLIs read. A Pi
 * backend credential has no env: Pi receives it as request data. Throws on a credential
 * that cannot be delivered, so callers fail fast instead of silently swallowing it.
 */
export function deliverCredential(provider: string, cred: ResolvedCredential): DeliveryResult {
  const vendor = normalizeCredentialVendor(provider);
  switch (vendor) {
    case 'anthropic':
      return deliverAnthropic(cred);
    case 'openai':
      return deliverOpenAi(cred);
    default:
      return deliverPiBackend(vendor, cred);
  }
}

function deliverAnthropic(cred: ResolvedCredential): DeliveryResult {
  if (cred.kind === 'api_key') return { env: { ANTHROPIC_API_KEY: cred.apiKey } };
  // Claude Pro/Max subscription, read by the native Claude SDK. It is not delivered
  // under a Pi variable: a Claude subscription runs only on the Claude provider.
  return { env: { CLAUDE_CODE_OAUTH_TOKEN: cred.oauthApiKey } };
}

function deliverOpenAi(cred: ResolvedCredential): DeliveryResult {
  if (cred.kind === 'api_key') return { env: { [CODEX_CREDENTIAL_ENV.apiKey]: cred.apiKey } };
  // ChatGPT subscription → the Codex provider logs its app-server in with these
  // in memory, so the user's CODEX_HOME stays theirs.
  const accountId = cred.rawCreds.accountId;
  if (typeof accountId !== 'string' || accountId === '') {
    throw new Error(
      'Stored OpenAI subscription has no ChatGPT account id; store it again with `archon ai login openai --name <name>`.'
    );
  }
  return {
    env: {
      [CODEX_CREDENTIAL_ENV.chatgptAccessToken]: cred.oauthApiKey,
      [CODEX_CREDENTIAL_ENV.chatgptAccountId]: accountId,
    },
  };
}

/** A Pi backend credential: validated here, delivered to Pi as request data, never env. */
function deliverPiBackend(vendor: string, cred: ResolvedCredential): DeliveryResult {
  // google-vertex is both api_key-capable and ambient: a stored Vertex key delivers, so
  // the key map is checked before the ambient list.
  if (vendor in PI_PROVIDER_ENV_VARS) {
    if (
      cred.kind === 'api_key' ||
      consumesStoredCredential(piDescriptor.credentials, vendor, 'oauth')
    )
      return { env: {} };
    throw new Error(
      `Vendor '${vendor}' (Pi backend) has no subscription delivery; connect an API key instead.`
    );
  }
  if (PI_AMBIENT_VENDORS.includes(vendor)) {
    // Ambient-ONLY vendors (amazon-bedrock): chains are detected from the environment,
    // never stored — a stored row for one is a connect bug.
    throw new Error(
      `Vendor '${vendor}' uses ambient cloud credentials and has no stored-credential delivery.`
    );
  }
  throw new Error(
    `Unknown credential vendor '${vendor}'. Known: ${[...KNOWN_VENDORS].sort().join(', ')}.`
  );
}

/** What a user's credentials deliver to a set of destination providers. */
export interface CredentialDelivery {
  /**
   * Per destination provider id that receives anything: what its requests alone carry
   * (`withUserCredentials`), never an env other processes inherit.
   */
  providers: Record<string, UserCredentialDelivery>;
  /** Exact secret values, for scrubbing a subprocess's output that echoes one. */
  protectedValues: string[];
}

/** A stored credential as request data, under its vendor id. */
function asUserCredential(vendor: string, cred: ResolvedCredential): UserCredential {
  return cred.kind === 'api_key'
    ? { vendor, kind: 'api_key', key: cred.apiKey }
    : { vendor, kind: 'oauth', grant: jsonGrant(cred.rawCreds) };
}

/** The stored OAuth blob is JSON from core's own flows; drop anything JSON cannot carry. */
function jsonGrant(
  rawCreds: OAuthCredentials
): Extract<UserCredential, { kind: 'oauth' }>['grant'] {
  return JSON.parse(JSON.stringify(rawCreds)) as Extract<
    UserCredential,
    { kind: 'oauth' }
  >['grant'];
}

/** Reads the user's current credential for a vendor from its owner, the key store. */
export type ReadCurrentCredential = (vendor: string) => Promise<ResolvedCredential>;

/** One stored credential under its vendor: the grant every destination is projected from. */
interface Current {
  vendor: string;
  cred: ResolvedCredential;
}

/** What one destination's requests carry; filled in place, so a refreshed grant reaches them. */
type Projection = { env: Record<string, string>; userCredentials: UserCredential[] };

/**
 * What `creds` deliver to each of the `destinations` (the agent providers a request
 * reaches). Each credential goes only to a destination whose catalog consumes it: as
 * request data for Pi, which authenticates from it in memory, and as env for every other
 * provider. Selecting which credentials to deliver is the caller's policy. Throws when one
 * cannot be delivered; the message names the vendor, never a value.
 *
 * A delivery is reused by every request it reaches (each node of a workflow run, including
 * nodes running at once), and a refresh can invalidate the grant it replaced. So Pi never
 * refreshes a delivered grant itself: it asks the delivery's `current`, which reads the
 * vendor's current grant from its owner (`readCurrent`, see `storedCredentialReader`). The
 * owner refreshes once and saves the rotation once. The answer becomes the vendor's current
 * grant here, and every later request, Pi's or another provider's, carries it.
 */
export function deliverUserCredentials(
  creds: readonly { provider: string; cred: ResolvedCredential }[],
  destinations: readonly string[],
  readCurrent: ReadCurrentCredential
): CredentialDelivery {
  const current: Current[] = creds.map(({ provider, cred }) => ({
    vendor: normalizeCredentialVendor(provider),
    cred,
  }));
  // Throws for a credential no destination can be given, whichever destinations ask.
  for (const { vendor, cred } of current) deliverCredential(vendor, cred);
  const projections = new Map<string, Projection>();
  const project = (): void => {
    for (const [destination, projection] of projections)
      projectInto(projection, destination, current);
  };
  const providers: Record<string, UserCredentialDelivery> = {};
  for (const destination of destinations) {
    const projection: Projection = { env: {}, userCredentials: [] };
    if (!projectInto(projection, destination, current)) continue;
    projections.set(destination, projection);
    providers[destination] =
      destination === piDescriptor.id
        ? {
            env: projection.env,
            userCredentials: projection.userCredentials,
            current: refreshCurrent(projection, current, readCurrent, project),
          }
        : { env: projection.env, userCredentials: [] };
  }
  const protectedValues = new Set([
    ...creds.flatMap(({ cred }) => (cred.kind === 'oauth' ? [cred.oauthApiKey] : [])),
    ...userCredentialSecretValues(current.map(entry => asUserCredential(entry.vendor, entry.cred))),
  ]);
  return { providers, protectedValues: [...protectedValues] };
}

/**
 * Fill `projection` in place with what `destination` receives of `current`. Returns false
 * when it consumes none of it.
 */
function projectInto(
  projection: Projection,
  destination: string,
  current: readonly Current[]
): boolean {
  const catalog = getRegistration(destination).credentials;
  const consumed = current.filter(entry =>
    consumesStoredCredential(catalog, entry.vendor, entry.cred.kind)
  );
  for (const key of Object.keys(projection.env)) delete projection.env[key];
  projection.userCredentials.length = 0;
  for (const { vendor, cred } of consumed) {
    const { env } = deliverCredential(vendor, cred);
    if (destination === piDescriptor.id)
      projection.userCredentials.push(asUserCredential(vendor, cred));
    else Object.assign(projection.env, env);
  }
  return consumed.length > 0;
}

/**
 * `projection`'s owner: reads a vendor's current grant from the store, makes it the
 * vendor's current grant here and projects it into every destination, so later requests
 * carry it. It answers only with what `projection` itself carries, so a destination never
 * gets a credential `projectInto` would not give it: neither a vendor it was not delivered
 * nor, after a reconnect, a kind it does not consume.
 */
function refreshCurrent(
  projection: Projection,
  current: Current[],
  readCurrent: ReadCurrentCredential,
  project: () => void
): (vendor: string) => Promise<UserCredential> {
  const carried = (vendor: string): UserCredential | undefined =>
    projection.userCredentials.find(credential => credential.vendor === vendor);
  return async requested => {
    const vendor = normalizeCredentialVendor(requested);
    const entry = current.find(candidate => candidate.vendor === vendor);
    if (entry === undefined || carried(vendor) === undefined) {
      throw new Error(`A provider asked for a '${vendor}' credential it was not delivered.`);
    }
    entry.cred = await readCurrent(vendor);
    project();
    const answer = carried(vendor);
    if (answer === undefined) {
      throw new Error(
        `The connected '${vendor}' credential changed to a kind this provider does not take.`
      );
    }
    return answer;
  };
}
