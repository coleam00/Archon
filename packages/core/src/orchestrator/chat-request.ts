import { tellOperator } from '@archon/paths/operator-warning';
import type { ProviderCapabilities, SendQueryOptions } from '@archon/providers/types';
import {
  getProviderCapabilities,
  getRegistration,
  isRegisteredProvider,
  providerRegistry,
} from '@archon/providers';
import type { ResolvedWorkflow } from '@archon/workflows/schemas/workflow';
import {
  buildBaseAiProfile,
  UserAiPrefsError,
  type UserAiPrefsLayer,
} from '@archon/workflows/base-ai-profile';
import { effectiveDbCredentialValues, loadUserAiPrefs } from '@archon/workflows/run-preflight';
import {
  isLiteralSpec,
  isTierName,
  resolveInstallModel,
  resolveModelSpec,
  resolveTierWithFallback,
  resolvePresetEffort,
  tierResolutionMessage,
  TierResolutionError,
  type ModelAliasPreset,
  type ResolvedAiProfile,
  type TierName,
} from '@archon/workflows/model-validation';
import type { IPlatformAdapter, Conversation, Codebase } from '../types';
import { consumesStoredCredential, withUserCredentials } from '@archon/provider-contract';
import { deliverUserCredentials, type CredentialDelivery } from '../credentials/delivery';
import { ConnectedCredentialUnavailableError } from '../credentials/unavailable-error';
import type { ResolveTurnGithubAccess, TurnGithubAccess } from '../github-auth/turn-github-access';
import { projectKeyOfCodebase, selectCredential } from '../credentials/selection';
import { requireUserAiPrefs, type UserAiPrefs } from '../db/user-ai-prefs-store';
import { loadConfig } from '../config/config-loader';
import type { MergedConfig } from '../config/config-types';
import { getCodebaseEnvVars } from '../db/env-vars';
import { generateTitle } from '../services/title-credential';
import { buildOrchestratorSystemAppend } from './prompt-builder';
import { getLog } from './agent-log';
import { chatWriters } from './chat-writers';
import { agentArchonHomeEnv } from '@archon/paths/archon-paths';
import {
  collectCredentialValues,
  MIN_PROCESS_SECRET_LENGTH,
} from '@archon/paths/credential-redaction';
import { withoutTelemetryChoice } from '@archon/paths/telemetry-env';
import { TURN_CREDENTIAL_ENV } from '@archon/paths/turn-credential-env';

export function applyPresetToRequestOptions(
  provider: string,
  preset: ModelAliasPreset,
  options: SendQueryOptions
): void {
  if (preset.effort === undefined) return;

  // One effort channel for every provider (#2556): the preset's rung goes on
  // nodeConfig and the provider clamps it into its own SDK vocabulary. The gate
  // is shared with `applyPresetOptions` in the DAG executor rather than
  // restated, so the same tier cannot mean different depths in chat and in a
  // workflow.
  const decision = resolvePresetEffort(providerRegistry, provider, preset.effort);
  if (!decision.ok) {
    // `unsupported` = the provider has no reasoning control at all. Warn instead
    // of silently dropping.
    getLog().warn(
      { provider, effort: preset.effort, valid: decision.valid },
      decision.reason === 'unsupported'
        ? 'orchestrator.preset_effort_unsupported'
        : 'orchestrator.preset_effort_unknown'
    );
    tellOperator(
      decision.reason === 'unsupported'
        ? `${provider} has no effort setting, so effort '${preset.effort}' is ignored.`
        : `Effort '${preset.effort}' is not one ${provider} knows, so it is ignored.`
    );
    return;
  }
  options.nodeConfig = { ...(options.nodeConfig ?? {}), effort: preset.effort };
}

interface ResolvedModelRequest {
  provider: string;
  model: string | undefined;
  preset?: ModelAliasPreset;
  /** When `modelRef` was a tier: which tier in the fallback chain matched. */
  matchedTier?: TierName;
}

export function resolveModelRequest(
  aiProfile: ResolvedAiProfile,
  modelRef: string,
  fallbackProvider: string
): ResolvedModelRequest {
  if (isTierName(modelRef)) {
    const { preset, matchedTier } = resolveTierWithFallback(aiProfile, modelRef);
    return { provider: preset.provider, model: preset.model, preset, matchedTier };
  }
  const spec = resolveModelSpec(aiProfile, modelRef);
  if (isLiteralSpec(spec)) {
    return { provider: fallbackProvider, model: spec.literal };
  }
  return { provider: spec.provider, model: spec.model, preset: spec };
}

type ChatAiPrefs = UserAiPrefs & Pick<UserAiPrefsLayer, 'unusableDefault'>;

/**
 * Resolve the model request for the MAIN chat turn (#1998).
 *
 * Model precedence (chat call-site only — workflows keep resolving `large`):
 *   1. per-user `default_model` — applied only when the user's
 *      `default_provider` matches the effective provider (a stale pin must
 *      never ride a different provider). Routed through resolveModelRequest so
 *      `@alias` and tier refs keep working; an unresolvable ref (e.g. deleted
 *      alias) throws `UserAiPrefsError`, since another model is not the one pinned,
 *      and so does a pin whose stored default cannot be used.
 *   2. tier `large` from CONFIGURED tiers (user > repo > global).
 *   3. install `assistants.<p>.model` — outranks the BUILT-IN tier default
 *      only, never a configured tier ('inherit' means "SDK default", skip). A tier or
 *      `@alias` there resolves as it does for a workflow node (`resolveInstallModel`).
 *   4. built-in tier default.
 *
 * Title generation is NOT routed through this — it keeps the `small` tier.
 * With no user prefs and no `assistants.<p>.model`, this reduces byte-for-byte
 * to the previous `resolveModelRequest(aiProfile, 'large', provider)` call.
 */
export function resolveChatModelRequest(
  aiProfile: ResolvedAiProfile,
  configuredProviderKey: string,
  userAiPrefs: ChatAiPrefs,
  config: Pick<MergedConfig, 'assistants' | 'tiers'>
): ResolvedModelRequest {
  if (userAiPrefs.defaultModel !== undefined && userAiPrefs.unusableDefault) {
    throw userAiPrefs.unusableDefault;
  }
  if (
    userAiPrefs.defaultModel !== undefined &&
    userAiPrefs.defaultProvider === configuredProviderKey
  ) {
    try {
      return resolveModelRequest(aiProfile, userAiPrefs.defaultModel, configuredProviderKey);
    } catch {
      // The resolution error names the pin, and a cause is logged.
      throw new UserAiPrefsError(
        'default provider or model',
        new Error('The stored default model does not resolve')
      );
    }
  }
  const request = resolveTierRequestFor(aiProfile, 'large', configuredProviderKey, 'chat');
  if (request.matchedTier === undefined) return request;

  const tierConfigured =
    config.tiers?.[request.matchedTier] !== undefined ||
    userAiPrefs.tiers?.[request.matchedTier] !== undefined;
  if (tierConfigured) return request;

  const installModel = config.assistants[request.provider]?.model;
  if (typeof installModel === 'string' && installModel !== '' && installModel !== 'inherit') {
    const install = resolveInstallModel(aiProfile, request.provider, installModel);
    return install.preset ? install : { ...request, model: install.model };
  }
  return request;
}

/**
 * Resolve `tier` for one chat-side use. When no tier resolves, the
 * TierResolutionError names the use and the tier it needs (`large` for chat,
 * `small` for titles) and where to set it. Tiers stay the one contract chat
 * resolves through (#3007): a missing tier is never filled from `assistants.<p>.model`.
 */
function resolveTierRequestFor(
  aiProfile: ResolvedAiProfile,
  tier: TierName,
  provider: string,
  purpose: string
): ResolvedModelRequest {
  try {
    return resolveModelRequest(aiProfile, tier, provider);
  } catch (err) {
    if (!(err instanceof TierResolutionError)) throw err;
    throw new TierResolutionError(
      tierResolutionMessage(tier, aiProfile.defaultProvider ?? provider, purpose)
    );
  }
}

/** A resolved title-generation request: which provider to call, with fully resolved options. */
export interface TitleRequest {
  provider: string;
  options: SendQueryOptions;
}

/**
 * The title-generation request on the `small` tier. `env` is set on the options only when
 * the caller passes one.
 */
export function titleRequestOptions(
  aiProfile: ResolvedAiProfile,
  providerKey: string,
  config: Pick<MergedConfig, 'assistants'>,
  env?: Record<string, string>
): TitleRequest {
  const titleRequest = resolveTierRequestFor(
    aiProfile,
    'small',
    providerKey,
    'conversation titles'
  );
  const options: SendQueryOptions = {
    model: titleRequest.model,
    assistantConfig: { ...(config.assistants[titleRequest.provider] ?? {}) },
    ...(env !== undefined ? { env } : {}),
  };
  if (titleRequest.preset) {
    applyPresetToRequestOptions(titleRequest.provider, titleRequest.preset, options);
  }
  return { provider: titleRequest.provider, options };
}

/**
 * A chat turn's title request; undefined when the `small` tier needs preferences that cannot
 * be used. The turn's own model already resolved, so the title is skipped, not the reply.
 */
function usableTitleRequest(
  ...args: Parameters<typeof titleRequestOptions>
): TitleRequest | undefined {
  try {
    return titleRequestOptions(...args);
  } catch (err) {
    if (err instanceof UserAiPrefsError) return undefined;
    throw err;
  }
}

/**
 * Resolve provider + request options for conversation-title generation (#1855).
 *
 * Entry points that fire title generation outside a full chat turn
 * (create-with-message, web workflow run, CLI workflow run) resolve the `small` tier here —
 * config tiers plus per-user prefs when a userId is available — instead of
 * letting the provider fall through to its raw config-default model, which
 * the active account may not support (e.g. `gpt-5.3-codex` on ChatGPT-plan
 * Codex accounts). The chat path (`prepareChatTurnRequest`, #1873) reuses its
 * already-loaded config and profile instead; both paths build options through
 * `titleRequestOptions`.
 *
 * NEVER THROWS, so fire-and-forget callers stay safe. Returns undefined when the user's
 * AI preferences cannot be used: the title is skipped, not generated on another model. Any
 * other failure degrades to `{ provider: fallbackProvider, options: {} }`.
 */
export async function resolveTitleRequest(
  fallbackProvider: string,
  userId?: string,
  repoPath?: string
): Promise<TitleRequest | undefined> {
  try {
    const config = await loadConfig(repoPath);
    const { configuredProviderKey, aiProfile } = await resolveChatProfile(
      userId,
      fallbackProvider,
      config
    );
    return titleRequestOptions(aiProfile, configuredProviderKey, config);
  } catch (err) {
    if (err instanceof UserAiPrefsError) return undefined;
    getLog().warn(
      { err: err as Error, fallbackProvider },
      'orchestrator.title_request_resolve_failed'
    );
    return { provider: fallbackProvider, options: {} };
  }
}

const NO_CREDENTIAL: CredentialDelivery = { providers: {}, protectedValues: [] };

/**
 * Deliver the credential the conversation's project (else the install) chose for the turn's
 * own vendor (`selectCredential`), by the rule workflow preflight uses: the vendor is the
 * provider's `vendorFor(model)`, and a stored credential the provider does not consume is
 * not delivered. With nothing delivered the turn runs on the host's login, as a workflow
 * node does. Other vendors' credentials are never delivered, so one of them being broken
 * cannot stop the turn.
 *
 * Throws `ConnectedCredentialUnavailableError` when the selection refuses (the chosen
 * credential was removed, or none is chosen among stored ones) or the chosen credential
 * cannot be used: running the turn would authenticate with another account.
 */
async function deliverChatCredential(
  codebaseId: string | null,
  provider: string,
  model: string | undefined
): Promise<CredentialDelivery> {
  // An unregistered provider fails where it is used; the credential check must not mask it.
  if (!isRegisteredProvider(provider)) return NO_CREDENTIAL;
  const spec = getRegistration(provider).credentials;
  // A dynamic catalog or an unparsed Pi model has no static vendor and consumes no
  // stored credential, as in workflow preflight.
  const vendor = spec.vendorFor(model);
  if (vendor === undefined) return NO_CREDENTIAL;
  const selection = await selectCredential(vendor, await projectKeyOfCodebase(codebaseId));
  if (selection.state === 'refused') {
    throw new ConnectedCredentialUnavailableError(vendor, {
      reason: selection.message,
      retryable: false,
      fix: '',
    });
  }
  if (selection.state === 'native') return NO_CREDENTIAL;
  if (!consumesStoredCredential(spec, vendor, selection.kind)) return NO_CREDENTIAL;
  const stored = await chatWriters.readCredential(selection.id);
  if (stored.state !== 'usable') {
    throw new ConnectedCredentialUnavailableError(vendor, {
      reason:
        stored.state === 'not_connected' ? `'${selection.name}' was removed.` : stored.evidence,
      retryable: stored.state === 'check_failed',
    });
  }
  try {
    const delivered = [
      { id: selection.id, name: selection.name, provider: vendor, cred: stored.credential },
    ];
    return deliverUserCredentials(
      delivered,
      [provider],
      chatWriters.storedCredentialReader(delivered)
    );
  } catch (err) {
    getLog().error(
      { err: err as Error, vendor, name: selection.name },
      'orchestrator.provider_creds_deliver_failed'
    );
    throw new ConnectedCredentialUnavailableError(vendor, {
      reason: (err as Error).message,
      retryable: false,
    });
  }
}

/**
 * Conversations (DB ids) already nudged about a tier fallback. Process-lifetime
 * memory is intentional and sufficient: the nudge is a discovery aid, not
 * state — a server restart re-nudging once per conversation is acceptable.
 */
const tierFallbackNudgedConversations = new Set<string>();

interface ChatTurnRequestInput {
  platform: IPlatformAdapter;
  conversationId: string;
  conversation: Conversation;
  message: string;
  trimmedMessage: string;
  /** The message sender; undefined when the message names no user. */
  senderUserId: string | undefined;
  codebases: readonly Codebase[];
  workflows: readonly ResolvedWorkflow[];
  config: MergedConfig;
  cwd: string;
  /**
   * The operator's stop for this turn (`ConversationLockManager.cancel`). It reaches the
   * provider through its own contract, so every provider aborts the same way.
   */
  abortSignal: AbortSignal | undefined;
  /**
   * The chatting member's turn credential (`withTurnCredential` in orchestrator-agent.ts), or
   * undefined when the assistant's shell acts as the operator. Its presence is also what makes
   * the prompt a member's.
   */
  turnCredential: string | undefined;
  /** The turn's GitHub access (`withTurnGithubAccess`). */
  githubAccess: ResolveTurnGithubAccess;
  /**
   * Whether the message's sender may use `admin` operations (`adminMay`), whoever the
   * assistant's shell acts as; becomes the prompt's `PromptAudience.mayAdmin`.
   */
  mayAdmin: boolean;
}

export interface ChatTurnRequest {
  providerKey: string;
  requestOptions: SendQueryOptions;
  caps: ProviderCapabilities;
  /**
   * The secrets in the turn's env, for masking an error that echoes one. They are passed along,
   * not registered: registered values are never evicted, and each turn mints its own credential.
   */
  credentialValues: readonly string[];
}

/**
 * Resolve the provider, model, env and system prompt for one direct-chat turn, and start
 * title generation for an untitled conversation. Throws `ConnectedCredentialUnavailableError`
 * when the credential chosen for the turn's vendor cannot be used or none is chosen, and
 * `UserAiPrefsError` when the user's stored AI preferences cannot be used.
 */
export async function prepareChatTurnRequest(
  input: ChatTurnRequestInput
): Promise<ChatTurnRequest> {
  const {
    platform,
    conversationId,
    conversation,
    message,
    trimmedMessage,
    senderUserId,
    codebases,
    workflows,
    config,
    cwd,
  } = input;
  const executionUserId = resolveChatExecutionUser(senderUserId, conversation, conversationId);
  // The user's tiers, aliases and default assistant override install config.
  const { userAiPrefs, configuredProviderKey, aiProfile } = await resolveChatProfile(
    executionUserId,
    conversation.ai_assistant_type,
    config
  );
  // Main chat model: per-user default_model > configured `large` tier >
  // install assistants.<p>.model > built-in tier default (#1998).
  const chatRequest = resolveChatModelRequest(aiProfile, configuredProviderKey, userAiPrefs, {
    assistants: config.assistants,
    tiers: config.tiers,
  });
  await reportTierFallback(platform, conversationId, conversation.id, chatRequest);
  const providerKey = chatRequest.provider;
  const dbEnvVars = await loadChatCodebaseEnv(conversation.codebase_id);
  // The credential the conversation's project (else the install) chose: env for Claude and
  // Codex, merged LAST so it wins over file/db env, and request data for Pi. The user who
  // sent the turn does not choose it.
  const delivery = await deliverChatCredential(
    conversation.codebase_id,
    providerKey,
    chatRequest.model
  );
  const configuredEnv = withoutTelemetryChoice({ ...config.envVars, ...dbEnvVars });
  // The install's own home, last: project env cannot move the install the turn's shell acts on.
  const baseEnv = { ...configuredEnv, ...agentArchonHomeEnv() };
  const caps = getProviderCapabilities(providerKey);
  const systemAppend = await buildOrchestratorSystemAppend(
    conversation,
    codebases,
    workflows,
    caps.nativeTools ? 'tools' : 'cli',
    {
      member: input.turnCredential !== undefined,
      mayAdmin: input.mayAdmin,
      projectChoice: platform.projectChoice,
    }
  );
  const requestOptions: SendQueryOptions = withUserCredentials(
    {
      assistantConfig: { ...(config.assistants[providerKey] ?? {}) },
      env: baseEnv,
      model: chatRequest.model,
      appendSystemPrompt: systemAppend,
      abortSignal: input.abortSignal,
    },
    delivery.providers[providerKey]
  );
  carryTurnIdentity(
    requestOptions,
    providerKey,
    caps,
    input.turnCredential,
    await input.githubAccess(configuredEnv)
  );
  // Warn if provider doesn't support env injection but env vars are configured
  const envVarCount = Object.keys({
    ...configuredEnv,
    ...delivery.providers[providerKey]?.env,
  }).length;
  if (envVarCount > 0 && !caps.envInjection) {
    getLog().warn({ provider: providerKey, envVarCount }, 'orchestrator.unsupported_env_injection');
    tellOperator(
      `${providerKey} cannot receive environment variables, so the ${String(envVarCount)} configured ones are not passed.`
    );
  }
  if (chatRequest.preset) {
    applyPresetToRequestOptions(providerKey, chatRequest.preset, requestOptions);
  }

  const titleRequest =
    !conversation.title && !trimmedMessage.startsWith('/')
      ? usableTitleRequest(aiProfile, configuredProviderKey, config, baseEnv)
      : undefined;
  if (titleRequest) {
    void generateTitle(conversation.id, message, titleRequest, cwd, conversation.codebase_id);
  }
  const env = requestOptions.env ?? {};
  // As in a workflow run, a project variable is secret whatever its name. The length floor keeps
  // one such as `DEBUG=1` from masking every "1" in an error.
  const projectValues = effectiveDbCredentialValues(dbEnvVars, env).filter(
    value => value.length >= MIN_PROCESS_SECRET_LENGTH
  );
  const credentialValues = collectCredentialValues(
    env,
    requestOptions.protectedEnvKeys,
    projectValues
  );
  return { providerKey, requestOptions, caps, credentialValues };
}

/**
 * Set who the turn acts as last in its env: the member's turn credential and the turn's GitHub
 * access, so neither project env nor a delivered credential replaces or blanks them. A provider
 * that takes no env would give the assistant a shell acting as the install instead, so that turn
 * fails before it runs.
 */
function carryTurnIdentity(
  requestOptions: SendQueryOptions,
  providerKey: string,
  caps: ProviderCapabilities,
  turnCredential: string | undefined,
  github: TurnGithubAccess
): void {
  const identity = {
    ...github.env,
    ...(turnCredential === undefined ? {} : { [TURN_CREDENTIAL_ENV]: turnCredential }),
  };
  if (Object.keys(identity).length === 0) return;
  if (!caps.envInjection)
    throw new Error(
      `The '${providerKey}' assistant cannot be given this chat's identity, so its shell would act with the install's own access. Ask an admin to choose an assistant that takes environment variables for this install.`
    );
  requestOptions.env = { ...(requestOptions.env ?? {}), ...identity };
  if (github.protectedKeys.length > 0)
    requestOptions.protectedEnvKeys = [
      ...new Set([...(requestOptions.protectedEnvKeys ?? []), ...github.protectedKeys]),
    ];
}

function resolveChatExecutionUser(
  senderUserId: string | undefined,
  conversation: Conversation,
  conversationId: string
): string | undefined {
  if (senderUserId) return senderUserId;
  // Execution identity, whose AI preferences the turn uses: the message sender when the
  // adapter resolved one, else the conversation creator (solo installs / legacy rows /
  // surfaces without auth). Sender-first mirrors the workflow executor, which resolves
  // prefs from the run starter (#1976). It never chooses the turn's credential.
  if (conversation.user_id) {
    // No sender identity arrived with this turn: it uses the conversation CREATOR's prefs.
    getLog().warn(
      { conversationId, fallbackUserId: conversation.user_id },
      'orchestrator.execution_identity_creator_fallback'
    );
  }
  return conversation.user_id ?? undefined;
}

/**
 * The profile a chat turn or title resolves through. Both always need the user's
 * preferences (the default provider and a tier), so preferences that cannot be used throw.
 */
async function resolveChatProfile(
  userId: string | undefined,
  fallbackProvider: string,
  config: MergedConfig
): Promise<{
  userAiPrefs: ChatAiPrefs;
  configuredProviderKey: string;
  aiProfile: ResolvedAiProfile;
}> {
  const userAiPrefs = await loadUserAiPrefs({ getUserAiPrefs: requireUserAiPrefs }, userId);
  if (userAiPrefs instanceof UserAiPrefsError) throw userAiPrefs;
  const aiProfile = buildBaseAiProfile(userAiPrefs, {
    assistant: fallbackProvider,
    tiers: config.tiers,
    aliases: config.aliases,
  });
  return {
    userAiPrefs,
    configuredProviderKey: aiProfile.defaultProvider ?? fallbackProvider,
    aiProfile,
  };
}

async function reportTierFallback(
  platform: IPlatformAdapter,
  conversationId: string,
  dbConversationId: string,
  chatRequest: ResolvedModelRequest
): Promise<void> {
  // Tier-fallback nudge (mirrors dag.model_provider_conflict): chat asks for
  // 'large'; when that tier is unset and a sibling preset answered, tell the
  // user ONCE PER CONVERSATION, non-blocking — the dedup Set is what
  // keeps it from becoming a per-message banner (review C1). Only the main
  // chat request nags — the background title model ('small') falls back
  // silently. Delivery failure must never fail the chat turn.
  if (
    chatRequest.matchedTier !== undefined &&
    chatRequest.matchedTier !== 'large' &&
    !tierFallbackNudgedConversations.has(dbConversationId)
  ) {
    // Mark BEFORE attempting delivery: a failed send shouldn't retry the
    // nudge on every subsequent message either.
    tierFallbackNudgedConversations.add(dbConversationId);
    getLog().warn(
      {
        requestedTier: 'large',
        matchedTier: chatRequest.matchedTier,
        provider: chatRequest.provider,
        model: chatRequest.model,
      },
      'orchestrator.tier_fallback_nudge'
    );
    try {
      await platform.sendMessage(
        conversationId,
        `ℹ️ Model tier 'large' isn't configured — using the '${chatRequest.matchedTier}' preset ` +
          `(${chatRequest.provider}/${chatRequest.model ?? ''}). Set it in Settings → Model Tiers ` +
          'or `archon ai tier set large <provider> <model>`.'
      );
    } catch (nudgeErr) {
      getLog().warn(
        { err: nudgeErr as Error, conversationId },
        'orchestrator.tier_fallback_nudge_delivery_failed'
      );
    }
  }
}

async function loadChatCodebaseEnv(codebaseId: string | null): Promise<Record<string, string>> {
  let dbEnvVars: Record<string, string> = {};
  if (codebaseId) {
    try {
      dbEnvVars = await getCodebaseEnvVars(codebaseId);
    } catch (error) {
      getLog().warn({ err: error as Error, codebaseId }, 'codebase_env_vars_load_failed');
      tellOperator(
        `The project's stored variables could not be read, so this turn runs without them: ${(error as Error).message}`
      );
    }
  }
  return dbEnvVars;
}
