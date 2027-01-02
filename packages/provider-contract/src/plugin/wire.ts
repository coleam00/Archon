import { z } from 'zod';
import {
  executionContextSchema,
  settingSourcesSchema,
  nativeToolInputSchema,
  type NativeTool,
  systemPromptInputSchema,
  type SendQueryOptions,
  userCredentialSchema,
} from '../agent-provider';
import {
  listModelsRequestSchema,
  providerDiagnosticsSchema,
  providerModelCatalogSchema,
} from '../information';
import { providerCapabilitiesSchema } from '../capabilities';
import { credentialStatusSchema } from '../credential-status';
import type { AssertNever } from '../effort';
import { providerChunkSchema } from '../events';
import { credentialSpecSchema } from '../registration';
import { providerStopReasonSchema, type ProviderStopReason } from '../result';
import { skillDiscoverySchema } from '../skills';

export const PROVIDER_PLUGIN_PROTOCOL = 8;
export { PLUGIN_MAX_MESSAGE_BYTES as PROVIDER_PLUGIN_MAX_MESSAGE_BYTES } from './rpc';

export const providerPluginDescriptorSchema = z.object({
  protocol: z.literal(PROVIDER_PLUGIN_PROTOCOL),
  id: z.string().regex(/^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/),
  displayName: z.string().min(1),
  version: z.string().min(1),
  capabilities: providerCapabilitiesSchema,
  credentials: z.object({ kind: z.literal('static'), specs: z.array(credentialSpecSchema) }),
  configSchema: z.record(z.string(), z.json()),
  config: z
    .object({
      install: z.record(z.string(), z.json()),
      run: z.record(z.string(), z.json()),
      snapshot: z.record(z.string(), z.json()),
      stripUnknownKeys: z.literal(true).optional(),
    })
    .optional(),
  ownsUnprefixedModelRefs: z.literal(true).optional(),
  skillDiscovery: skillDiscoverySchema.optional(),
});
export type ProviderPluginDescriptor = z.infer<typeof providerPluginDescriptorSchema>;

export const HOST_ONLY_REQUEST_KEYS = [
  'abortSignal',
  'onAdmission',
  'onProcesses',
  // Crosses the wire as `_archon/turn_message` notifications, one per text, each answered
  // by an `_archon/turn_message_outcome`.
  'turnMessages',
  // Called through `_archon/current_credential` requests from the plugin.
  'currentUserCredential',
] as const satisfies readonly (keyof SendQueryOptions)[];
const configSchema = z.record(z.string(), z.json());
export const nativeToolSpecSchema = z.object({
  name: z.string().min(1),
  description: z.string(),
  inputSchema: nativeToolInputSchema,
});
export const providerSessionRequestSchema = z.strictObject({
  prompt: z.string(),
  cwd: z.string().min(1),
  resumeSessionId: z.string().optional(),
  model: z.string().optional(),
  systemPrompt: systemPromptInputSchema.optional(),
  appendSystemPrompt: z.string().optional(),
  outputFormat: z.object({ type: z.literal('json_schema'), schema: configSchema }).optional(),
  protectedEnvKeys: z.array(z.string()).readonly().optional(),
  userCredentialEnvKeys: z.array(z.string()).readonly().optional(),
  userCredentials: z.array(userCredentialSchema).readonly().optional(),
  maxBudgetUsd: z.number().optional(),
  fallbackModel: z.string().optional(),
  forkSession: z.boolean().optional(),
  forkAtTurnId: z.string().min(1).optional(),
  purpose: z.literal('title-generation').optional(),
  nodeConfig: configSchema.optional(),
  assistantConfig: configSchema.optional(),
  execContext: executionContextSchema.optional(),
  nativeTools: z.array(nativeToolSpecSchema).optional(),
  env: z.record(z.string(), z.string()).optional(),
});
export type ProviderSessionRequest = z.infer<typeof providerSessionRequestSchema>;
export type RequestOptionCoverage = AssertNever<
  Exclude<
    keyof SendQueryOptions,
    keyof ProviderSessionRequest | (typeof HOST_ONLY_REQUEST_KEYS)[number]
  >
>;
export type RequestOptionNames = AssertNever<
  Exclude<
    keyof ProviderSessionRequest,
    keyof SendQueryOptions | 'prompt' | 'cwd' | 'resumeSessionId'
  >
>;
type WireOptions = Omit<SendQueryOptions, 'nativeTools'> & {
  nativeTools?: Omit<NativeTool, 'handler'>[];
};
export type RequestOptionTypes = AssertNever<
  {
    [K in keyof WireOptions]: K extends keyof ProviderSessionRequest
      ? ProviderSessionRequest[K] extends WireOptions[K]
        ? never
        : K
      : never;
  }[keyof WireOptions] &
    string
>;

export const initializeRequestSchema = z.object({
  protocolVersion: z.literal(1),
  clientCapabilities: z.object({
    fs: z.object({ readTextFile: z.literal(false), writeTextFile: z.literal(false) }),
    terminal: z.literal(false),
    _meta: z.object({ archon: z.object({ protocol: z.literal(PROVIDER_PLUGIN_PROTOCOL) }) }),
  }),
});
export const initializeResponseSchema = z.object({
  protocolVersion: z.literal(1),
  agentCapabilities: z.object({ _meta: z.object({ archon: providerPluginDescriptorSchema }) }),
  authMethods: z.array(z.never()),
});
export const newSessionRequestSchema = z.object({
  cwd: z.string().min(1),
  mcpServers: z.array(z.never()),
  _meta: z.object({ archon: z.object({ request: providerSessionRequestSchema }) }),
});
export const newSessionResponseSchema = z.object({ sessionId: z.string().min(1) });
export const promptRequestSchema = z.object({
  sessionId: z.string().min(1),
  // Zod emits no length bounds for a tuple; publish the exactly-one rule the parse enforces.
  prompt: z
    .tuple([z.object({ type: z.literal('text'), text: z.string() })])
    .check(z.minLength(1), z.maxLength(1)),
});
export const promptResponseSchema = z.object({ stopReason: providerStopReasonSchema });
export const cancelNotificationSchema = z.object({ sessionId: z.string().min(1) });
/** One `turnMessages` text, for the live turn of `sessionId`. */
export const turnMessageNotificationSchema = cancelNotificationSchema.extend({
  text: z.string().min(1),
  /** Names the text in its outcome notification; absent from a host that reads no outcome. */
  messageId: z.string().min(1).optional(),
});
const turnMessageOutcomeBase = cancelNotificationSchema.extend({ messageId: z.string().min(1) });
/** What the plugin's provider reported for the `_archon/turn_message` that `messageId` names. */
export const turnMessageOutcomeNotificationSchema = z.discriminatedUnion('outcome', [
  turnMessageOutcomeBase.extend({ outcome: z.literal('delivered') }),
  turnMessageOutcomeBase.extend({ outcome: z.literal('refused'), error: z.string() }),
]);
export const chunkNotificationSchema = cancelNotificationSchema.extend({
  chunk: providerChunkSchema,
});
export const toolCallRequestSchema = cancelNotificationSchema.extend({
  name: z.string().min(1),
  input: z.record(z.string(), z.json()),
  providerCallId: z.string().min(1).optional(),
});
export const toolCallResponseSchema = z.object({ text: z.string() });
/** The plugin's provider asks for `vendor`'s current delivered credential during `sessionId`'s turn. */
export const currentCredentialRequestSchema = cancelNotificationSchema.extend({
  vendor: z.string().min(1),
});
export const currentCredentialResponseSchema = z.object({ credential: userCredentialSchema });
export const logNotificationSchema = z.object({
  level: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace']),
  msg: z.string(),
  bindings: z.record(z.string(), z.json()),
});
export type ProviderLog = z.infer<typeof logNotificationSchema>;
export type ProviderLogSink = (record: ProviderLog) => Promise<void>;

export const checkCredentialRequestSchema = z.object({
  execContext: executionContextSchema.optional(),
  cwd: z.string().min(1).optional(),
  settingSources: settingSourcesSchema.optional(),
  model: z.string().optional(),
  assistantConfig: configSchema.optional(),
});
export const checkCredentialParamsSchema = checkCredentialRequestSchema.extend({
  env: z.record(z.string(), z.string()).optional(),
});
export const resolveCredentialModelRequestSchema = checkCredentialRequestSchema
  .pick({ model: true, assistantConfig: true })
  .extend({
    cwd: z.string().min(1),
  });
export const resolveCredentialModelResponseSchema = z.object({ model: z.string().optional() });

/** `model` is the model the host resolved for this provider, when it has one. */
export const diagnoseRequestSchema = checkCredentialRequestSchema.pick({
  model: true,
  assistantConfig: true,
});

// ACP requires a stopReason even when the provider cannot report one. This response
// is lifecycle acknowledgement only; the host's result comes from the unchanged chunk.
export function acpStopReason(
  reason: ProviderStopReason | undefined,
  cancelled: boolean
): ProviderStopReason {
  return cancelled ? 'cancelled' : (reason ?? 'end_turn');
}

export const providerPluginWireSchemas = {
  ProviderPluginDescriptor: providerPluginDescriptorSchema,
  ProviderSessionRequest: providerSessionRequestSchema,
  ProviderInitializeRequest: initializeRequestSchema,
  ProviderInitializeResponse: initializeResponseSchema,
  ProviderNewSessionRequest: newSessionRequestSchema,
  ProviderNewSessionResponse: newSessionResponseSchema,
  ProviderPromptRequest: promptRequestSchema,
  ProviderPromptResponse: promptResponseSchema,
  ProviderCancelNotification: cancelNotificationSchema,
  ProviderTurnMessageNotification: turnMessageNotificationSchema,
  ProviderTurnMessageOutcomeNotification: turnMessageOutcomeNotificationSchema,
  ProviderChunkNotification: chunkNotificationSchema,
  ProviderToolCallRequest: toolCallRequestSchema,
  ProviderToolCallResponse: toolCallResponseSchema,
  ProviderCurrentCredentialRequest: currentCredentialRequestSchema,
  ProviderCurrentCredentialResponse: currentCredentialResponseSchema,
  ProviderLogNotification: logNotificationSchema,
  ProviderCheckCredentialRequest: checkCredentialParamsSchema,
  ProviderCheckCredentialResponse: credentialStatusSchema,
  ProviderResolveCredentialModelRequest: resolveCredentialModelRequestSchema,
  ProviderResolveCredentialModelResponse: resolveCredentialModelResponseSchema,
  ProviderDiagnoseRequest: diagnoseRequestSchema,
  ProviderDiagnoseResponse: providerDiagnosticsSchema,
  ProviderListModelsRequest: listModelsRequestSchema,
  ProviderListModelsResponse: providerModelCatalogSchema,
};
