/**
 * SDK-free shapes exchanged by providers, the engine and hosts. zod is the only
 * dependency, so plugin providers can depend on this contract too.
 * The JSON Schema in `schema/` is generated from these schemas by
 * `src/scripts/generate-schema.ts` (`bun run generate:provider-contract-schema`).
 */
export {
  providerFailureClassSchema,
  providerFailureSchema,
  type ProviderFailure,
  type ProviderFailureClass,
} from './failure';
export {
  providerLifecycleEventSchema,
  providerLifecycleWaitedMsSchema,
  type ProviderLifecycleEvent,
} from './lifecycle';
export {
  providerCredentialInputSchema,
  providerCredentialKeySchema,
  providerCredentialKeysSchema,
  type ProviderCredentialInput,
  type ProviderCredentialKey,
} from './credential-input';
export {
  credentialSourceSchema,
  credentialStatusSchema,
  type CredentialSource,
  type CredentialStatus,
} from './credential-status';
export {
  providerResultSchema,
  providerStopReasonSchema,
  resolvedModelSchema,
  SESSION_PREVIEW_LENGTH,
  sessionPreview,
  tokenUsageSchema,
  modelCallUsageSchema,
  type ModelCallUsage,
  type ProviderResult,
  type ProviderStopReason,
  type ResolvedModel,
  type TokenUsage,
} from './result';
export {
  agentMessageChunkSchema,
  agentThoughtChunkSchema,
  compactionSchema,
  hookSchema,
  heartbeatSchema,
  mcpServerStatusSchema,
  providerChunkSchema,
  providerEventSchema,
  providerSessionSchema,
  providerWarningSchema,
  stateUpdateSchema,
  subtaskSchema,
  subtaskTerminalStatusSchema,
  TOOL_OUTPUT_MAX_CHARS,
  toolCallSchema,
  toolCallStatusSchema,
  toolCallUpdateSchema,
  toolCallDisplayName,
  truncateToolOutput,
  warningSchema,
  type ProviderChunk,
  type ProviderEvent,
  type ProviderSession,
  type ProviderWarning,
} from './events';
export { awaitingTurnSettlement, providerSettledSchema, type ProviderSettled } from './settled';
export {
  createTurnMessageQueue,
  TURN_MESSAGE_REFUSED_WARNING_CODE,
  type TurnMessageQueue,
} from './turn-messages';
export { providerCapabilitiesSchema, type ProviderCapabilities } from './capabilities';

export {
  EFFORT_LADDER,
  isEffortRung,
  clampEffort,
  type EffortRung,
  type AssertNever,
} from './effort';
export {
  addResultUsage,
  mergeTokenUsage,
  reportedCostUsd,
  type ResultUsageTotal,
} from './result';
export {
  isObjectSchemaNode,
  findStrictSchemaIssues,
  visitJsonSchema,
  type StrictSchemaIssue,
} from './output-schema';
export {
  agentDefinitionSchema,
  executionContextSchema,
  systemPromptInputSchema,
  systemPromptText,
  type AgentDefinition,
  dockerExecPrefix,
  defineNativeToolInputSchema,
  type MessageChunk,
  type ResultChunk,
  type SystemPromptInput,
  type ExecutionContext,
  type AgentRequestOptions,
  type UserCredential,
  userCredentialSchema,
  oauthGrantSecretValues,
  userCredentialSecretValues,
  withUserCredentials,
  type UserCredentialDelivery,
  type NativeToolProperty,
  type NativeToolInputSchema,
  type NativeTool,
  type NodeConfig,
  type ProviderAdmissionEvent,
  type SendQueryOptions,
  type IAgentProvider,
  type PiExtensionPosture,
} from './agent-provider';
export {
  MAINTAINED_PROVIDER_IDS,
  isMaintainedProvider,
  missingProviderMessage,
  knownMissingProviderMessage,
  noDefaultProviderMessage,
  NO_DEFAULT_PROVIDER_MESSAGE,
  NoDefaultProviderError,
  NO_DEFAULT_PROVIDER_REFUSALS,
  type NoDefaultProviderRefusal,
  PROVIDER_INSTALL_COMMAND,
  providerVersionMismatchMessage,
  CREDENTIAL_KINDS,
  STORED_CREDENTIAL_KINDS,
  credentialSpecSchema,
  UnknownProviderError,
  InvalidProviderRunConfigError,
  type ProviderDefaults,
  type ProviderConfigScope,
  type ProviderConfigParser,
  type ProviderDefaultsMap,
  type CredentialKind,
  type CredentialSpec,
  type ProviderCredentialCatalog,
  type StoredCredentialKind,
  consumesStoredCredential,
  hasInstallCredentialEnv,
  unconsumedStoredCredentialReason,
  type ProviderRegistration,
  type ProviderDescriptor,
  type ProviderRegistry,
  assertProviderRegistrationAllowed,
  hasValidProviderCapabilities,
  requireProvider,
  parseProviderRunModel,
} from './registration';
export {
  declaredSkillRoots,
  skillDiscoverySchema,
  type SkillDiscovery,
  type SkillRootScope,
} from './skills';

export { buildProviderSubprocessEnv } from './agent-provider';

export {
  expandMcpConfigEnv,
  mcpServerMap,
  parseMcpConfigText,
  resolveMcpEnvSource,
  type CheckedMcpServer,
  type McpEnvRequest,
  type McpEnvSource,
  type McpServerMap,
} from './mcp-config';

export {
  findListedModel,
  offeredEffortLevels,
  listModelsRequestSchema,
  modelCatalogScopeSchema,
  providerDiagnosticsSchema,
  providerModelCatalogSchema,
  providerModelSchema,
  type ListModelsRequest,
  type ModelCatalogScope,
  type ProviderDiagnostics,
  type ProviderModel,
  type ProviderModelCatalog,
} from './information';

export {
  CONFIG_ERROR_MESSAGE_KEY,
  CONFIG_STRING_NORMALIZATION_KEY,
  configStringNormalizationSchema,
  normalizeConfigString,
  normalizedConfigString,
  snapshotConfigSchema,
  withConfigError,
} from './config-schema';

export { nativeToolInputParser } from './native-tools';
export { nativeToolInputSchema } from './agent-provider';

export {
  normalizeJsonSchemaForOpenAiStrict,
  findPreparedStrictSchemaIssues,
  type PreparedStrictSchemaIssue,
} from './strict-output-schema';
