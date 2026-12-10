/**
 * Which model and which credential a Pi call runs with. A turn and the login check
 * resolve both here, so they read the same auth store and models config and reach
 * the same credential decision.
 *
 * Only type imports from the Pi SDK: callers pass the dynamically imported module
 * (see the lazy-load note in ./provider.ts).
 */
import {
  collectCredentialValues,
  redactCredentialValues,
} from '@archon/paths/credential-redaction';
import { createLogger } from '@archon/paths';
import {
  oauthGrantSecretValues,
  userCredentialSecretValues,
  type CredentialStatus,
  type SendQueryOptions,
  type UserCredential,
} from '@archon/provider-contract';
import type { Credential, CredentialStore, ModelsErrorCode } from '@earendil-works/pi-ai';
import type { ModelRuntime } from '@earendil-works/pi-coding-agent';
import { ClassifiedProviderError } from '../../shared/failure';
import { normalizeCredentialVendor } from '../../credential-catalog';
import { parsePiModelRef } from './model-ref';
// Pi provider id → env var name used by pi-ai's getEnvApiKey(). Generated
// from the installed pi-ai SDK (full backend coverage) — see
// scripts/generate-pi-vendor-map.ts; `bun run check:pi-vendor-map` guards drift.
import { piEnvVarNames } from './env-vars';
import { PI_PROVIDER_ENV_VARS, PI_SUBSCRIPTION_BACKENDS } from './pi-vendor-map.generated';
import { createRequestModelRuntime, type RequestModelRuntime } from './request-auth';

let cachedLog: ReturnType<typeof createLogger> | undefined;
function getLog(): ReturnType<typeof createLogger> {
  if (!cachedLog) cachedLog = createLogger('provider.pi');
  return cachedLog;
}

export function resolvePiModel(
  modelRef: string | undefined,
  cwd: string,
  piCodingAgent: Pick<typeof import('@earendil-works/pi-coding-agent'), 'SettingsManager'>
): NonNullable<ReturnType<typeof parsePiModelRef>> {
  if (!modelRef) {
    try {
      const settingsManager = piCodingAgent.SettingsManager.create(cwd);
      const settings = settingsManager.getGlobalSettings();
      // SettingsManager records malformed/unreadable settings via
      // drainErrors() rather than throwing, so a broken settings.json yields
      // default (empty) settings here. Drain + log them so that case is
      // visible instead of being swallowed behind the "requires a model"
      // error below (this branch may throw before the main settings load
      // that would otherwise surface them).
      for (const { scope, error: settingsErr } of settingsManager.drainErrors()) {
        getLog().warn({ scope, err: settingsErr }, 'pi.settings_default_model_read_error');
      }
      const provider = settings.defaultProvider?.trim();
      const modelId = settings.defaultModel?.trim();
      if (provider && modelId) {
        modelRef = `${provider}/${modelId}`;
        getLog().info({ modelRef }, 'pi.model_defaulted_from_settings');
      }
    } catch (err) {
      // Non-fatal: settings.json may be absent (user never ran `pi`) or
      // unreadable. Fall through to the explicit "requires a model" error
      // below rather than swallowing the missing-model condition.
      getLog().debug({ err }, 'pi.settings_default_model_read_failed');
    }
  }
  if (!modelRef) {
    throw new ClassifiedProviderError(
      'misconfigured',
      'Pi provider requires a model. Set `model` on the workflow node or `assistants.pi.model` in .archon/config.yaml, ' +
        'or select a default model in the `pi` CLI (writes defaultProvider/defaultModel to ~/.pi/agent/settings.json). ' +
        "Format: '<pi-provider-id>/<model-id>' (e.g. 'google/gemini-2.5-pro')."
    );
  }
  const parsed = parsePiModelRef(modelRef);
  if (!parsed) {
    throw new ClassifiedProviderError(
      'misconfigured',
      `Invalid Pi model ref: '${modelRef}'. Expected format '<pi-provider-id>/<model-id>' (e.g. 'google/gemini-2.5-pro').`
    );
  }

  return parsed;
}

/**
 * Whether `error` is pi-ai's `ModelsError` with `code`. Matched on its `name` and `code`
 * tokens, not `instanceof`: the coding agent can load its own copy of pi-ai (the install
 * resolves one per peer set), and an error from that copy is not an instance of ours.
 */
function isPiModelsError(error: unknown, code: ModelsErrorCode): boolean {
  return (
    error instanceof Error &&
    error.name === 'ModelsError' &&
    (error as Error & { code?: unknown }).code === code
  );
}

/**
 * Pi's own credential for `providerId`, resolved the way a turn resolves it. `checkAuth`
 * says whether a credential is configured; `getAuth` then resolves it, which refreshes an
 * OAuth grant and runs a command-backed key. `checkAuth` alone reports a models.json key
 * command as configured without running it, so a failing command would pass the check.
 * `apiKey` is the resolved key, which a turn inspects and reuses. Evidence has every
 * value in `credentialValues` redacted: Pi's errors can echo a configured credential.
 */
export async function resolvePiAuth(
  runtime: Pick<ModelRuntime, 'checkAuth' | 'getAuth' | 'listCredentials'>,
  providerId: string,
  credentialValues: readonly string[],
  signal?: AbortSignal
): Promise<{ status: CredentialStatus; apiKey?: string }> {
  // Without an Archon env mapping the provider may be a local one that needs no credential.
  const missing: CredentialStatus = {
    state: PI_PROVIDER_ENV_VARS[providerId] ? 'not_connected' : 'not_checked',
    source: 'native',
  };
  try {
    signal?.throwIfAborted();
    if (!(await runtime.checkAuth(providerId, { signal }))) {
      // Pi resolves a stored auth.json `!command` key while checking, and a failed command
      // leaves the stored entry with no key. That is a broken credential, not a missing one.
      // The store is read directly: Pi's availability snapshot stays empty when any other
      // provider's check throws.
      const stored = await runtime.listCredentials({ signal });
      if (stored.some(credential => credential.providerId === providerId)) {
        return {
          status: {
            state: 'unusable',
            source: 'native',
            evidence: `Pi's stored credential for '${providerId}' in auth.json did not resolve to a key. If it is a \`!command\`, check that the command succeeds and prints the key.`,
          },
        };
      }
      return { status: missing };
    }
    const resolution = await runtime.getAuth(providerId, { signal });
    // Pi runs a key command synchronously and ignores the signal, so a cancel during it
    // is only visible here.
    signal?.throwIfAborted();
    if (!resolution) return { status: { state: 'not_connected', source: 'native' } };
    return { status: { state: 'usable', source: 'native' }, apiKey: resolution.auth.apiKey };
  } catch (error) {
    return {
      status: {
        state: isPiModelsError(error, 'auth') ? 'unusable' : 'check_failed',
        source: 'native',
        evidence: redactCredentialValues(
          error instanceof Error ? error.message : String(error),
          credentialValues
        ),
      },
    };
  }
}

/**
 * The credential decision a Pi turn makes before its session starts; the login check
 * reports the same one. A model outside Pi's static catalog may belong to an extension
 * provider, which manages its credential outside Pi's store (kiro uses AWS SSO), so a
 * missing credential is not an error for it.
 */
export async function resolvePiTurnAuth(
  runtime: Pick<ModelRuntime, 'checkAuth' | 'getAuth' | 'listCredentials'>,
  providerId: string,
  catalogued: boolean,
  credentialValues: readonly string[],
  signal?: AbortSignal
): Promise<{ status: CredentialStatus; apiKey?: string }> {
  if (!catalogued) return { status: { state: 'not_checked', source: 'native' } };
  return resolvePiAuth(runtime, providerId, credentialValues, signal);
}

/**
 * The env and delivered credentials a Pi turn authenticates with; the login check builds
 * it here too, so both read the same keys. `credentialEnv` layers request env over
 * process.env over assistant config env (a turn copies config env into process.env only
 * where a key is unset). It supplies the env key that overrides a stored credential and
 * the values a models.json `${VAR}` reference is substituted with. `credentialValues`
 * lists the values to redact from Pi's errors, delivered secrets included. `delivered` holds the user's connected
 * credentials from the request (`userCredentials`), never from env: Pi receives no user
 * credential as env, so neither Pi nor its tools can read one there.
 */
export interface PiAuthEnv {
  credentialEnv: Readonly<Record<string, string>>;
  credentialValues: readonly string[];
  protectedEnvKeys: readonly string[] | undefined;
  delivered: DeliveredPiCredentials | undefined;
}

/**
 * The user's delivered credentials in Pi's terms: `entries` keyed by the Pi backend each
 * one serves, and `backends` from each credential's vendor to that backend. `onRotated`
 * hands a grant Pi refreshed back to the host as the vendor's credential.
 */
interface DeliveredPiCredentials {
  entries: Readonly<Record<string, Credential>>;
  backends: ReadonlyMap<string, string>;
  onRotated: ((backend: string, credential: Credential) => Promise<void>) | undefined;
}

/**
 * Archon's credentials in Pi's `Credential` shape. A subscription runs on the backend its
 * vendor's subscription serves (`openai` on `openai-codex`, whose refresh uses the same
 * OAuth client Archon's ChatGPT login does); anything else runs on the vendor's own id.
 */
function deliveredPiCredentials(
  credentials: readonly UserCredential[] | undefined,
  onUserCredentialRotated: SendQueryOptions['onUserCredentialRotated']
): DeliveredPiCredentials | undefined {
  if (!credentials?.length) return undefined;
  const entries: Record<string, Credential> = {};
  const backends = new Map<string, string>();
  for (const credential of credentials) {
    const vendor = normalizeCredentialVendor(credential.vendor);
    const backend =
      credential.kind === 'oauth' ? (PI_SUBSCRIPTION_BACKENDS[vendor] ?? vendor) : vendor;
    entries[backend] =
      credential.kind === 'api_key'
        ? { type: 'api_key', key: credential.key }
        : // Core's OAuth flows store Pi's grant fields (access, refresh, expires, accountId).
          ({ ...credential.grant, type: 'oauth' } as Credential);
    backends.set(vendor, backend);
  }
  const vendors = new Map([...backends].map(([vendor, backend]) => [backend, vendor]));
  const onRotated =
    onUserCredentialRotated &&
    (async (backend: string, credential: Credential): Promise<void> => {
      const vendor = vendors.get(backend);
      // Only a refresh rewrites an entry, and only an OAuth grant refreshes.
      if (vendor === undefined || credential.type !== 'oauth') return;
      const { type: _type, ...grant } = credential;
      await onUserCredentialRotated({
        vendor,
        kind: 'oauth',
        grant: JSON.parse(JSON.stringify(grant)) as Extract<
          UserCredential,
          { kind: 'oauth' }
        >['grant'],
      });
    });
  return { entries, backends, onRotated };
}

export function piAuthEnv(
  configEnv: Readonly<Record<string, string>> | undefined,
  requestEnv: Readonly<Record<string, string>> | undefined,
  protectedEnvKeys?: readonly string[],
  userCredentials?: readonly UserCredential[],
  onUserCredentialRotated?: SendQueryOptions['onUserCredentialRotated']
): PiAuthEnv {
  const credentialEnv: Record<string, string> = { ...configEnv };
  for (const [key, value] of Object.entries(process.env)) {
    if (value !== undefined) credentialEnv[key] = value;
  }
  // An empty request value counts as unset, as Pi's own `${VAR}` lookup
  // (`env[name] || process.env[name]`) treats it; an empty host value still hides config
  // env, because a turn copies config env into process.env only where a key is unset.
  for (const [key, value] of Object.entries(requestEnv ?? {})) {
    if (value) credentialEnv[key] = value;
  }
  return {
    credentialEnv,
    credentialValues: collectCredentialValues(
      credentialEnv,
      protectedEnvKeys,
      userCredentialSecretValues(userCredentials ?? [])
    ),
    protectedEnvKeys,
    delivered: deliveredPiCredentials(userCredentials, onUserCredentialRotated),
  };
}

export async function applyPiEnvOverride(
  runtime: Pick<ModelRuntime, 'setRuntimeApiKey'>,
  providerId: string,
  authEnv: PiAuthEnv,
  usesDeliveredStore: boolean
): Promise<void> {
  // A delivered credential is authoritative: no env key overrides it.
  if (usesDeliveredStore) return;
  const env = authEnv.credentialEnv;
  // The first of pi-ai's names that carries a value: a delivered key lands on the first,
  // a hand-set fallback on a later one.
  const key = piEnvVarNames(providerId)
    .map(name => env[name])
    .find(Boolean);
  if (key) await runtime.setRuntimeApiKey(providerId, key);
}

/**
 * A Claude subscription runs only on the Claude provider (AGENTS.md: provider
 * authentication), so the Anthropic hint points there instead of at `pi /login`. Archon
 * stores one credential per vendor, so `archon ai key set anthropic` would replace the
 * user's subscription and is not offered either.
 */
export function piNotConnectedMessage(providerId: string): string {
  const envVarNames = piEnvVarNames(providerId);
  const envHint =
    envVarNames.length > 0
      ? ` Set ${envVarNames.join(' or ')} in the environment or codebase env vars (.archon/config.yaml env: section).`
      : '';
  if (providerId === 'anthropic') {
    return (
      `Pi auth: no Anthropic API key. Pi runs Anthropic models with an API key.${envHint} ` +
      'A Claude subscription runs on the Claude provider: use `provider: claude`.'
    );
  }
  return `Pi auth: no credentials for provider '${providerId}'.${envHint} Or run \`pi\` and type \`/login\` locally.`;
}

/**
 * Pi's credential store over Archon's delivered entries, held only in memory. Pi's SDK
 * exports the `CredentialStore` contract but no in-memory implementation, so this is one:
 * `modify` and `delete` run one at a time, as the contract requires, because Pi refreshes
 * an OAuth grant inside `modify`. It holds a copy, so a refresh never touches the caller's
 * entries. A refresh can invalidate the grant it replaced, so each grant `modify` writes
 * goes to `onWrite` (the host, which saves it as the user's credential) before `modify`
 * returns; nothing is written to disk here.
 */
export function deliveredCredentialStore(
  entries: Readonly<Record<string, Credential>>,
  onWrite?: (providerId: string, credential: Credential) => Promise<void>
): DeliveredCredentialStore {
  const data = new Map(Object.entries(structuredClone({ ...entries })));
  // Every secret the store has held, rotated tokens included: a backend can echo a token
  // Pi refreshed into the store mid-turn as well as the one Archon delivered.
  const held = new Set<string>();
  const hold = (credential: Credential): void => {
    const values =
      credential.type === 'api_key' ? [credential.key] : oauthGrantSecretValues(credential);
    for (const value of values) if (value) held.add(value);
  };
  for (const credential of data.values()) hold(credential);
  let writes: Promise<unknown> = Promise.resolve();
  const serialized = <T>(write: () => Promise<T>): Promise<T> => {
    const result = writes.then(write);
    writes = result.catch(() => undefined);
    return result;
  };
  return {
    read: async providerId => data.get(providerId),
    list: async () => [...data].map(([providerId, { type }]) => ({ providerId, type })),
    modify: (providerId, fn) =>
      serialized(async () => {
        const next = await fn(data.get(providerId));
        if (next !== undefined) {
          hold(next);
          data.set(providerId, next);
          await onWrite?.(providerId, next);
        }
        return data.get(providerId);
      }),
    delete: providerId =>
      serialized(async () => {
        data.delete(providerId);
      }),
    heldSecrets: () => [...held],
  };
}

/** The delivered store, which also reports every secret it has held. */
export type DeliveredCredentialStore = CredentialStore & { heldSecrets(): readonly string[] };

/**
 * The runtime a Pi call authenticates with. `secretValues` is every value to mask from a
 * backend's error text, read when an error arrives: the call's credential values and every
 * secret the delivered store has held, so a token Pi rotated mid-turn is covered.
 */
export type PiModelRuntime = RequestModelRuntime & {
  usesDeliveredStore: boolean;
  secretValues(): readonly string[];
};

/**
 * The ModelRuntime a Pi turn authenticates with. The login check builds the same one, so
 * both read the same auth store and models config and see the same model catalog.
 *
 * Creating it refreshes the runtime, as Pi itself does. The refresh restores Pi's persisted
 * model catalog (models newer than the bundled one), which decides whether a model is
 * catalogued and so how its credential is checked. The refresh also runs Pi's availability
 * pass, which reads every provider's stored auth.json credential and so runs each stored
 * `!command` key, not only the selected provider's. Pi caches a stored command's output for
 * the life of the process. A models.json key command is not run here.
 *
 * Archon delivers per-user credentials (API keys + subscriptions) as request data
 * (`userCredentials`), and the runtime reads them from an in-memory store: nothing is
 * written to disk or placed in env, and the user's ~/.pi/agent/ files are untouched. Pi
 * reads exactly one store, so the delivered one is used only for a provider it holds an
 * entry for; any other provider reads the user's own auth.json, with its own locking and
 * refresh write-back, so a `pi /login` for that backend keeps working. A provider whose
 * vendor has a delivered credential that serves another backend is refused rather than run
 * on the user's own login. A grant Pi refreshes in the delivered store goes back to the
 * host (`onUserCredentialRotated`), which saves it as the user's stored credential.
 *
 * For a provider with no Archon env mapping, `${VAR}` references in the user's models.json
 * are substituted from `credentialEnv` into a per-call models.json. The SDK resolves them
 * only from `process.env`, which holds neither request env nor, in the login check, config
 * env; substituting from the one env makes the check and a turn resolve the same value
 * (see `./request-auth.ts`). The caller must `release()` the result once it stops using
 * the runtime: the file lives as long as the runtime does.
 */
export async function createPiModelRuntime(
  piCodingAgent: typeof import('@earendil-works/pi-coding-agent'),
  provider: string,
  authEnv: PiAuthEnv,
  signal?: AbortSignal
): Promise<PiModelRuntime> {
  const { delivered } = authEnv;
  const holdsProvider = delivered?.entries[provider] !== undefined;
  const vendor = normalizeCredentialVendor(provider);
  const backend = delivered?.backends.get(vendor);
  if (!holdsProvider && backend !== undefined) {
    throw new ClassifiedProviderError(
      'misconfigured',
      `The connected ${vendor} credential runs on Pi's ${backend} backend, not ${provider}: ` +
        `use ${backend}/<model>, or connect a ${vendor} credential that ${provider} accepts.`
    );
  }
  const credentials = holdsProvider
    ? deliveredCredentialStore(delivered.entries, delivered.onRotated)
    : undefined;
  const authoritativeCredential = credentials !== undefined;
  const requestRuntime = await createRequestModelRuntime(
    options => piCodingAgent.ModelRuntime.create({ ...options, ...(signal ? { signal } : {}) }),
    credentials,
    authoritativeCredential || piEnvVarNames(provider).length === 0
      ? {
          provider,
          env: authEnv.credentialEnv,
          protectedEnvKeys: authEnv.protectedEnvKeys,
          authoritativeCredential,
        }
      : undefined
  );
  return {
    ...requestRuntime,
    usesDeliveredStore: credentials !== undefined,
    secretValues: () => [...authEnv.credentialValues, ...(credentials?.heldSecrets() ?? [])],
  };
}

/** createPiModelRuntime for a turn, whose failure names the auth files to check. */
export async function openTurnModelRuntime(
  piCodingAgent: typeof import('@earendil-works/pi-coding-agent'),
  provider: string,
  authEnv: PiAuthEnv
): Promise<PiModelRuntime> {
  try {
    return await createPiModelRuntime(piCodingAgent, provider, authEnv);
  } catch (err) {
    // A refused delivered credential is already classified and names no auth file.
    if (err instanceof ClassifiedProviderError) throw err;
    const message = redactCredentialValues((err as Error).message, authEnv.credentialValues);
    getLog().error({ message, piProvider: provider }, 'pi.auth_storage_init_failed');
    // Unclassified: this step both reads the operator's files and writes a per-call
    // temp file, and this catch does not tell those failures apart.
    throw new Error(
      `Pi auth storage init failed: ${message}. Check that ~/.pi/agent/auth.json ` +
        '(or $PI_CODING_AGENT_DIR/auth.json) is valid JSON and readable.'
    );
  }
}

/**
 * Resolve a turn's credential, and refuse the turn when it has none it can use.
 * Per-request env vars override auth.json entries via setRuntimeApiKey — codebase-scoped
 * env vars win over the user's global Pi login. setRuntimeApiKey stays runtime-only (no
 * auth.json disk write, unlike AuthStorage.set).
 */
export async function authorizePiTurn(
  requestModelRuntime: PiModelRuntime,
  provider: string,
  catalogued: boolean,
  authEnv: PiAuthEnv,
  signal: AbortSignal | undefined
): Promise<void> {
  const modelRuntime = requestModelRuntime.runtime;
  await applyPiEnvOverride(modelRuntime, provider, authEnv, requestModelRuntime.usesDeliveredStore);
  const { status: authStatus, apiKey } = await resolvePiTurnAuth(
    modelRuntime,
    provider,
    catalogued,
    authEnv.credentialValues,
    signal
  );
  switch (authStatus.state) {
    case 'not_connected':
      throw new ClassifiedProviderError('auth', piNotConnectedMessage(provider));
    case 'unusable':
      throw new ClassifiedProviderError('auth', authStatus.evidence);
    case 'check_failed':
      // An abort during the check is the caller's cancel, not a credential failure.
      if (signal?.aborted) throw new Error('Query aborted');
      throw new Error(authStatus.evidence);
    case 'not_checked':
      // A local provider that needs no credential, or an extension's model.
      if (catalogued) getLog().info({ piProvider: provider }, 'pi.auth_missing');
      break;
    case 'usable':
      if (apiKey) await pinModelsJsonCommandKey(modelRuntime, provider, apiKey, signal);
      break;
  }
}

/**
 * Pi runs a models.json key command on every getAuth, so the session's request
 * would run it again. Pin the key the check just resolved as a runtime-only key;
 * Pi reads a runtime key before models.json, so the command runs once per node.
 * The pinned key is fixed for the whole node: a short-lived token the command prints
 * can expire before a long node ends. Only a catalogued model reaches here; an
 * extension provider's model is not_checked, so Pi keeps running its key command
 * on each request.
 * A stored auth.json credential wins over models.json and may be an OAuth grant Pi
 * refreshes in session, so it is never pinned. The store is read directly: Pi's
 * auth status falls back to models.json when another provider's check throws.
 */
async function pinModelsJsonCommandKey(
  modelRuntime: ModelRuntime,
  provider: string,
  apiKey: string,
  signal: AbortSignal | undefined
): Promise<void> {
  if (modelRuntime.getProviderAuthStatus(provider).source !== 'models_json_command') return;
  const stored = await modelRuntime.listCredentials({ signal });
  if (stored.some(credential => credential.providerId === provider)) return;
  try {
    await modelRuntime.setRuntimeApiKey(provider, apiKey);
  } catch (error) {
    // Pi's CredentialSynchronizationError carries the key on `credential`; rethrow
    // without it so an error log cannot serialize the key.
    throw new Error(error instanceof Error ? error.message : String(error));
  }
}
