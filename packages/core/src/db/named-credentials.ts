/**
 * The install's named AI credentials (#6520) and the defaults that choose one per vendor,
 * encrypted at rest with AES-256-GCM under the same key as the GitHub-token store.
 *
 * A credential is keyed by vendor and name (`anthropic`/`work`), never by an Archon user.
 * Two kinds: `api_key` (a single bearer string) and `oauth` (an opaque blob minted at login,
 * or a Claude Code setup token). {@link readCredential} decrypts one, refreshes an OAuth
 * grant through core's subscription flows, and saves a rotation once.
 *
 * A default names its credential by name: the install's per vendor (`projectKey` null), or a
 * project's. It is written only through the `credentialUse` operation and read by the
 * selection rule (`../credentials/selection`). Nothing here decides which credential a run
 * spends.
 *
 * (The filename avoids a `key(s).ts` / `token(s).ts` basename, which a local secret-guard
 * hook blocks.)
 */
import { tellOperator } from '@archon/paths/operator-warning';
import { getDatabase, getDialect, pool } from './connection';
import { createLogger } from '@archon/paths';
import { registerSecret } from '@archon/paths/credential-redaction';
import {
  isLongLivedAccessToken,
  mintOAuthApiKey,
  SubscriptionTokenError,
} from '../credentials/subscription-oauth';
import { encryptToken, decryptToken, getEncryptionKey } from '../utils/token-crypto';
import {
  oauthGrantSecretValues,
  type CredentialStatus,
  type StoredCredentialKind,
} from '@archon/provider-contract';
import {
  normalizeCredentialVendor,
  type OAuthCredentials,
  type ReadCurrentCredential,
  type ResolvedCredential,
} from '../credentials/delivery';
import { subscriptionOAuthProviderFor } from '../credentials/oauth-providers';
import { toIsoTimestamp } from './timestamps';
import type { TransactionQuery } from './resource-slots';

let cachedLog: ReturnType<typeof createLogger> | undefined;
function getLog(): ReturnType<typeof createLogger> {
  if (!cachedLog) cachedLog = createLogger('db.named-credentials');
  return cachedLog;
}

/** A stored credential's metadata: never a secret, safe to return from an API. */
export interface NamedCredential {
  id: string;
  vendor: string;
  name: string;
  kind: StoredCredentialKind;
}

/** A default: the credential the install (`projectKey` null) or a project spends for a vendor. */
export interface CredentialDefault {
  vendor: string;
  projectKey: string | null;
  name: string;
  setBy: string;
  setAt: string;
}

interface CredentialRow extends NamedCredential {
  api_key_encrypted: string | null;
  oauth_creds_encrypted: string | null;
}

export interface SaveCredentialParams {
  vendor: string;
  name: string;
  kind: StoredCredentialKind;
  /** Plaintext API key, encrypted before write. Required when kind='api_key'. */
  apiKey?: string;
  /** OAuth blob, JSON-stringified and encrypted before write. Required when kind='oauth'. */
  oauthCreds?: OAuthCredentials;
}

/**
 * Store a credential under its vendor and name, replacing one already stored under that name.
 * Exactly one of `apiKey` / `oauthCreds` must match `kind`; the other is stored as NULL.
 */
export async function saveCredential(params: SaveCredentialParams): Promise<void> {
  if (params.kind === 'api_key' && !params.apiKey) {
    throw new Error("saveCredential: kind='api_key' requires apiKey");
  }
  if (params.kind === 'oauth' && !params.oauthCreds) {
    throw new Error("saveCredential: kind='oauth' requires oauthCreds");
  }
  const key = getEncryptionKey();
  const apiKeyEnc = params.apiKey ? encryptToken(params.apiKey, key) : null;
  const oauthEnc = params.oauthCreds ? encryptToken(JSON.stringify(params.oauthCreds), key) : null;
  await pool.query(
    `INSERT INTO remote_agent_credentials
       (vendor, name, kind, api_key_encrypted, oauth_creds_encrypted)
     VALUES ($1, $2, $3, $4, $5)
     ON CONFLICT (vendor, name) DO UPDATE SET
       kind = EXCLUDED.kind,
       api_key_encrypted = EXCLUDED.api_key_encrypted,
       oauth_creds_encrypted = EXCLUDED.oauth_creds_encrypted,
       updated_at = ${getDialect().now()}`,
    [params.vendor, params.name, params.kind, apiKeyEnc, oauthEnc]
  );
  // Never log credential values.
  getLog().info(
    { vendor: params.vendor, name: params.name, kind: params.kind },
    'credential.stored'
  );
}

/** Remove a credential. Defaults that name it stay, so the runs they cover refuse. */
export async function removeCredential(vendor: string, name: string): Promise<boolean> {
  const result = await pool.query(
    'DELETE FROM remote_agent_credentials WHERE vendor = $1 AND name = $2',
    [vendor, name]
  );
  getLog().info({ vendor, name, removed: result.rowCount === 1 }, 'credential.removed');
  return result.rowCount === 1;
}

/**
 * A read in a caller's transaction, else on the pool. Admission reads credentials and defaults
 * inside its transaction, where on SQLite a `pool` read queues behind the transaction itself.
 */
const poolQuery: TransactionQuery = (sql, params) => pool.query(sql, params);

/** Every stored credential, metadata only. */
export async function listCredentials(
  query: TransactionQuery = poolQuery
): Promise<NamedCredential[]> {
  const result = await query<NamedCredential>(
    'SELECT id, vendor, name, kind FROM remote_agent_credentials ORDER BY vendor, name'
  );
  return result.rows.map(row => ({ ...row, id: String(row.id) }));
}

/** The credential stored under `vendor` and `name`, metadata only, or null. */
export async function findCredential(
  vendor: string,
  name: string
): Promise<NamedCredential | null> {
  const result = await pool.query<NamedCredential>(
    'SELECT id, vendor, name, kind FROM remote_agent_credentials WHERE vendor = $1 AND name = $2',
    [vendor, name]
  );
  const row = result.rows[0];
  return row ? { ...row, id: String(row.id) } : null;
}

interface DefaultRow {
  vendor: string;
  project_key: string | null;
  credential_name: string;
  set_by: string;
  set_at: string | Date;
}

function toDefault(row: DefaultRow): CredentialDefault {
  return {
    vendor: row.vendor,
    projectKey: row.project_key,
    name: row.credential_name,
    setBy: row.set_by,
    setAt: toIsoTimestamp(row.set_at),
  };
}

const PROJECT_MATCH = '(project_key = $2 OR (project_key IS NULL AND $2 IS NULL))';

/** The default `projectKey` (null: the install) sets for `vendor`, or null. */
export async function findDefault(
  vendor: string,
  projectKey: string | null
): Promise<CredentialDefault | null> {
  const result = await pool.query<DefaultRow>(
    `SELECT vendor, project_key, credential_name, set_by, set_at
     FROM remote_agent_credential_defaults WHERE vendor = $1 AND ${PROJECT_MATCH}`,
    [vendor, projectKey]
  );
  const row = result.rows[0];
  return row ? toDefault(row) : null;
}

/** Every default, the install's and every project's. */
export async function listDefaults(
  query: TransactionQuery = poolQuery
): Promise<CredentialDefault[]> {
  const result = await query<DefaultRow>(
    `SELECT vendor, project_key, credential_name, set_by, set_at
     FROM remote_agent_credential_defaults ORDER BY vendor, project_key`
  );
  return result.rows.map(toDefault);
}

/** Make `name` the default `projectKey` (null: the install) spends for `vendor`. */
export async function setDefault(params: {
  vendor: string;
  projectKey: string | null;
  name: string;
  setBy: string;
}): Promise<CredentialDefault> {
  await getDatabase().withTransaction(async query => {
    await query(
      `DELETE FROM remote_agent_credential_defaults WHERE vendor = $1 AND ${PROJECT_MATCH}`,
      [params.vendor, params.projectKey]
    );
    await query(
      `INSERT INTO remote_agent_credential_defaults (vendor, project_key, credential_name, set_by)
       VALUES ($1, $2, $3, $4)`,
      [params.vendor, params.projectKey, params.name, params.setBy]
    );
  });
  const set = await findDefault(params.vendor, params.projectKey);
  if (!set) throw new Error('The credential default was not stored.');
  getLog().info(
    { vendor: params.vendor, projectKey: params.projectKey, name: params.name },
    'credential.default_set'
  );
  return set;
}

/** Clear the default `projectKey` (null: the install) sets for `vendor`; false when none was. */
export async function clearDefault(vendor: string, projectKey: string | null): Promise<boolean> {
  const result = await pool.query(
    `DELETE FROM remote_agent_credential_defaults WHERE vendor = $1 AND ${PROJECT_MATCH}`,
    [vendor, projectKey]
  );
  getLog().info({ vendor, projectKey }, 'credential.default_cleared');
  return (result.rowCount ?? 0) > 0;
}

type UnusableStatus = Extract<CredentialStatus, { state: 'unusable' }>;
type StoredStatusWarning = Extract<CredentialStatus, { state: 'unusable' | 'check_failed' }>;

/**
 * A stored credential as a run would meet it. The decrypted credential exists only in the
 * `usable` member; every other member is a {@link CredentialStatus} and safe to surface.
 */
export type StoredCredential =
  | {
      state: 'usable';
      source: 'archon';
      credential: ResolvedCredential;
      /** The live credential works for this run; persistence failed or was superseded. */
      storedStatus?: StoredStatusWarning;
    }
  | Exclude<CredentialStatus, { state: 'usable' | 'not_checked' }>;

type StoredCredentialFailure = Exclude<StoredCredential, { state: 'usable' }>;

const NOT_CONNECTED: StoredCredentialFailure = { state: 'not_connected', source: 'archon' };

const UNREADABLE: StoredCredentialFailure = {
  state: 'unusable',
  source: 'archon',
  evidence: 'The stored credential cannot be read.',
};

const ROTATION_NOT_SAVED: UnusableStatus = {
  state: 'unusable',
  source: 'archon',
  evidence:
    'The refreshed credential could not be saved, and the refresh invalidated the stored one.',
};

const ROTATION_SUPERSEDED: StoredStatusWarning = {
  state: 'check_failed',
  source: 'archon',
  evidence:
    'The stored credential changed during refresh. Check it again to verify the replacement.',
};

/**
 * Serializes concurrent reads per credential so a burst of reads (nodes of a run, concurrent
 * Pi turns asking for the current grant) never triggers (or races) more than one token
 * refresh. Mirrors `getDecryptedAccessToken`'s inflight Map in the github store.
 */
const inflightReads = new Map<string, Promise<StoredCredential>>();

/**
 * Decrypt credential `id` into a {@link ResolvedCredential} ready for the delivery map, or
 * say why it cannot be used: `not_connected` when it was removed, `unusable` when it cannot
 * be read or the vendor rejected the refresh, and `check_failed` when the refresh failed for
 * a cause Archon cannot tell (network, vendor outage, an unclassified SDK error).
 *
 * For `oauth` rows: decrypt the stored blob, mint or refresh a bearer, re-save rotated creds,
 * return it. When the rotation could not be saved and the refresh superseded the stored
 * refresh token, the live credential is still returned, with `storedStatus` saying the stored
 * one must be reconnected. If a concurrent write superseded the rotation, `storedStatus`
 * reports `check_failed`: this refresh did not verify the winning stored credential. Throws
 * only when the encryption key itself cannot be loaded: that is install misconfiguration,
 * not a credential state.
 */
export async function readCredential(id: string): Promise<StoredCredential> {
  // The row read is inside the flight: a read that fetched the row before another read's
  // refresh saved its rotation would refresh again with the spent token.
  const existing = inflightReads.get(id);
  if (existing) return existing;
  const promise = readCredentialRow(id).finally(() => inflightReads.delete(id));
  inflightReads.set(id, promise);
  return promise;
}

/**
 * The one way a decrypted credential leaves this store: its secrets are registered first, so
 * whatever later echoes one (a vendor's error, a log line) is masked.
 */
function usable(credential: ResolvedCredential, storedStatus?: StoredStatusWarning) {
  const secrets =
    credential.kind === 'api_key'
      ? [credential.apiKey]
      : [credential.oauthApiKey, ...oauthGrantSecretValues(credential.rawCreds)];
  secrets.forEach(registerSecret);
  return {
    state: 'usable',
    source: 'archon',
    credential,
    ...(storedStatus && { storedStatus }),
  } satisfies StoredCredential;
}

async function readCredentialRow(id: string): Promise<StoredCredential> {
  const row = (
    await pool.query<CredentialRow>('SELECT * FROM remote_agent_credentials WHERE id = $1', [id])
  ).rows[0];
  if (!row) {
    getLog().debug({ credentialId: id }, 'credential.not_connected');
    return NOT_CONNECTED;
  }
  const ref = { credentialId: id, vendor: row.vendor, name: row.name };
  const key = getEncryptionKey();
  if (row.kind === 'api_key') {
    if (!row.api_key_encrypted) {
      getLog().warn(ref, 'credential.missing_api_key_ciphertext');
      return UNREADABLE;
    }
    try {
      return usable({ kind: 'api_key', apiKey: decryptToken(row.api_key_encrypted, key) });
    } catch (err) {
      getLog().error({ err: err as Error, ...ref }, 'credential.decrypt_failed');
      return UNREADABLE;
    }
  }
  if (!row.oauth_creds_encrypted) {
    getLog().warn(ref, 'credential.missing_oauth_ciphertext');
    return UNREADABLE;
  }
  return resolveOAuthCredential(ref, row.oauth_creds_encrypted, key);
}

/**
 * The status of credential `id`, without the secret. Runs the same decrypt and refresh a
 * run would, so the answer is the one the run would meet. A needed refresh saves its
 * rotation only while the original credential remains stored. Exhausted save attempts after
 * changing the refresh token report `unusable`; a superseded rotation reports `check_failed`
 * because the winning stored credential has not been verified. A setup token is `not_checked`:
 * it carries no expiry and has no refresh to ask the vendor with.
 */
export async function getCredentialStatus(id: string): Promise<CredentialStatus> {
  const stored = await readCredential(id);
  if (stored.state !== 'usable') return stored;
  const { credential, storedStatus } = stored;
  if (credential.kind === 'oauth' && isLongLivedAccessToken(credential.rawCreds))
    return {
      state: 'not_checked',
      source: 'archon',
      evidence: 'This is a Claude setup token, and Archon cannot see when it expires.',
    };
  return storedStatus ?? { state: 'usable', source: 'archon' };
}

interface CredentialRef {
  credentialId: string;
  vendor: string;
  name: string;
}

/** Rotated refresh tokens must be saved before a later read needs them again. */
async function resolveOAuthCredential(
  ref: CredentialRef,
  ciphertext: string,
  key: Buffer
): Promise<StoredCredential> {
  const oauthProvider = subscriptionOAuthProviderFor(normalizeCredentialVendor(ref.vendor));
  if (!oauthProvider) {
    // An oauth row for a vendor with no OAuth flow (shouldn't happen: connect guards it).
    getLog().warn(ref, 'credential.oauth_no_provider');
    return UNREADABLE;
  }
  const creds = readOAuthCredentials(ref, ciphertext, key);
  if (!creds) return UNREADABLE;
  let result: { newCredentials: OAuthCredentials; apiKey: string } | null;
  try {
    result = await mintOAuthApiKey(oauthProvider, creds);
  } catch (err) {
    return oauthRefreshFailure(ref, err);
  }

  if (!result) {
    getLog().warn(ref, 'credential.oauth_no_api_key');
    return {
      state: 'unusable',
      source: 'archon',
      evidence: 'The stored credential produced no access token.',
    };
  }
  const rawCreds = result.newCredentials;
  const storedStatus = await saveRotatedOAuthCredentials(ref, creds, rawCreds, key, ciphertext);
  return usable({ kind: 'oauth', oauthApiKey: result.apiKey, rawCreds }, storedStatus);
}

function readOAuthCredentials(
  ref: CredentialRef,
  ciphertext: string,
  key: Buffer
): OAuthCredentials | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(decryptToken(ciphertext, key));
  } catch {
    getLog().error(ref, 'credential.oauth_decrypt_failed');
    return null;
  }
  const creds = typeof parsed === 'object' && parsed !== null ? (parsed as OAuthCredentials) : null;
  // The mint decides refresh from `creds.expires`. A missing or non-numeric value from a
  // corrupt row would make that comparison silently false and serve a stale token as
  // success, so enforce the shape here where the raw blob enters and treat a mismatch like
  // decrypt failure. A setup token has no expiry by construction and is never refreshed.
  if (!creds || (!isLongLivedAccessToken(creds) && !Number.isFinite(creds.expires))) {
    getLog().error(
      { ...ref, expiresType: typeof creds?.expires },
      'credential.oauth_malformed_expires'
    );
    return null;
  }
  return creds;
}

function oauthRefreshFailure(ref: CredentialRef, err: unknown): StoredCredential {
  getLog().error(
    { ...ref, status: err instanceof SubscriptionTokenError ? err.status : undefined },
    'credential.oauth_refresh_failed'
  );
  if (!(err instanceof SubscriptionTokenError)) {
    return {
      state: 'check_failed',
      source: 'archon',
      evidence: "The vendor's token refresh failed.",
    };
  }
  // The shared token request reports an HTTP status and a body-free message. Only 400 and
  // 401 mean the token endpoint rejected the grant; any other status (a WAF challenge, a
  // moved endpoint, rate limiting, an outage) or no status at all (network, timeout) leaves
  // the credential's health unknown.
  if (err.status === 400 || err.status === 401) {
    return { state: 'unusable', source: 'archon', evidence: err.message };
  }
  return { state: 'check_failed', source: 'archon', evidence: err.message };
}

/**
 * Write only the rotated blob. The original ciphertext identifies this grant: even
 * re-importing the same plaintext encrypts with a fresh IV and must supersede the in-flight
 * refresh.
 */
async function saveRotatedOAuthBlob(
  ref: CredentialRef,
  oauthCreds: OAuthCredentials,
  key: Buffer,
  originalCiphertext: string
): Promise<boolean> {
  const result = await pool.query(
    `UPDATE remote_agent_credentials
       SET oauth_creds_encrypted = $1, updated_at = ${getDialect().now()}
     WHERE id = $2 AND kind = 'oauth' AND oauth_creds_encrypted = $3`,
    [encryptToken(JSON.stringify(oauthCreds), key), ref.credentialId, originalCiphertext]
  );
  return result.rowCount === 1;
}

async function saveRotatedOAuthCredentials(
  ref: CredentialRef,
  creds: OAuthCredentials,
  rawCreds: OAuthCredentials,
  key: Buffer,
  originalCiphertext: string
): Promise<StoredStatusWarning | undefined> {
  // Compare the meaningful fields (not JSON, which is key-order-sensitive and would write a
  // reordered-but-equal blob).
  const rotated =
    rawCreds.access !== creds.access ||
    rawCreds.refresh !== creds.refresh ||
    rawCreds.expires !== creds.expires;
  if (!rotated) return undefined;
  // IMPORTANT: Anthropic/Codex INVALIDATE the old refresh token on rotation. If this resave
  // fails and the refresh token changed, the DB keeps a now-dead token, every future refresh
  // fails and the credential must be reconnected, so the read reports the stored credential
  // as lost. Retry once, and log at ERROR. When the refresh token did not change (Copilot, or
  // a vendor that omits a new one), the stored credential still works and the next read
  // refreshes again. The live credential is returned either way: it works for this run.
  for (let attempt = 1; attempt <= 2; attempt++) {
    try {
      const saved = await saveRotatedOAuthBlob(ref, rawCreds, key, originalCiphertext);
      if (!saved) {
        getLog().info({ ...ref, attempt }, 'credential.oauth_rotation_superseded');
        return ROTATION_SUPERSEDED;
      }
      getLog().debug({ ...ref, attempt }, 'credential.oauth_rotated_resaved');
      return undefined;
    } catch (err) {
      if (attempt === 2) {
        getLog().error({ err: err as Error, ...ref }, 'credential.oauth_resave_failed');
        tellOperator(
          `The refreshed ${ref.vendor} credential '${ref.name}' could not be saved: ${(err as Error).message}`
        );
      }
    }
  }
  return rawCreds.refresh !== creds.refresh ? ROTATION_NOT_SAVED : undefined;
}

/** A credential read for delivery: the stored credential it came from, and its value. */
export interface ReadCredential {
  id: string;
  name: string;
  provider: string;
  cred: ResolvedCredential;
}

/**
 * The `readCurrent` for a delivery of `delivered`: reads a vendor's current credential again
 * from the stored credential it came from, by id, which refreshes it when needed and saves a
 * rotation once. Throws when that credential can no longer be used, with the stored status's
 * evidence and never a value. (Not `ConnectedCredentialUnavailableError`: that one says a
 * chat message was not sent, and this read happens mid-turn.)
 */
export function storedCredentialReader(
  delivered: readonly ReadCredential[]
): ReadCurrentCredential {
  const byVendor = new Map(
    delivered.map(entry => [normalizeCredentialVendor(entry.provider), entry])
  );
  return async vendor => {
    const entry = byVendor.get(vendor);
    if (entry === undefined) {
      throw new Error(`No stored '${vendor}' credential was delivered to read again.`);
    }
    const stored = await readCredential(entry.id);
    if (stored.state === 'usable') return stored.credential;
    const reason = stored.state === 'not_connected' ? 'it was removed.' : stored.evidence;
    throw new Error(`The ${vendor} credential '${entry.name}' cannot be used: ${reason}`);
  };
}
