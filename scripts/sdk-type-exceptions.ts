export type SdkTypeException = {
  file: string;
  name: string;
  reason: string;
} & (
  | { kind: 'independent' }
  | {
      kind: 'boundary';
      sdkModule: string;
      /**
       * The relationship every type-check asserts between the local declaration and the SDK
       * export, in the comparison `check-sdk-type-drift.ts --write` renders into
       * `sdk-boundary-conformance.generated.ts`.
       */
      comparison: 'fields' | 'sdk-subset' | 'local-subset';
      /**
       * For a subset comparison: every member except these must also match exactly, by name.
       * The listed members are the ones that differ on purpose.
       */
      exactExcept?: readonly string[];
    }
);

export const SDK_TYPE_EXCEPTIONS: readonly SdkTypeException[] = [
  {
    file: 'packages/core/src/credentials/delivery.ts',
    name: 'OAuthCredentials',
    kind: 'boundary',
    reason:
      'Unvalidated encrypted vendor blobs must accept legacy and vendor-specific data; Pi token credentials are a narrower supported subset. Core stays SDK-free.',
    sdkModule: '@earendil-works/pi-ai/oauth',
    comparison: 'sdk-subset',
  },
  {
    file: 'packages/core/src/credentials/subscription-oauth.ts',
    name: 'OAuthAuthInfo',
    kind: 'boundary',
    reason: 'Core-owned subscription authorization callback stays SDK-free.',
    sdkModule: '@earendil-works/pi-ai/oauth',
    comparison: 'fields',
  },
  {
    file: 'packages/core/src/credentials/subscription-oauth.ts',
    name: 'OAuthDeviceCodeInfo',
    kind: 'boundary',
    reason:
      'Core subscription flow uses the device-code fields shared with Pi, without its optional timing hints.',
    sdkModule: '@earendil-works/pi-ai/oauth',
    comparison: 'fields',
  },
  {
    file: 'packages/core/src/credentials/subscription-oauth.ts',
    name: 'OAuthLoginCallbacks',
    kind: 'boundary',
    reason:
      'Core callbacks accept Pi prompts but require manual code input and allow unlabeled selection options. Core stays SDK-free.',
    sdkModule: '@earendil-works/pi-ai/oauth',
    comparison: 'local-subset',
    exactExcept: ['onManualCodeInput', 'onPrompt', 'onSelect'],
  },
  {
    file: 'packages/core/src/db/state-documents.ts',
    name: 'Query',
    kind: 'independent',
    reason: 'Derived IDatabase query method, not a Claude streaming query.',
  },
  {
    file: 'packages/isolation/src/pr-state.test.ts',
    name: 'ExecResult',
    kind: 'independent',
    reason: 'Git subprocess test result with stdout/stderr, not Pi extension execution output.',
  },
  {
    file: 'packages/provider-contract/src/agent-provider.ts',
    name: 'AgentDefinition',
    kind: 'boundary',
    reason: 'SDK-free inline-agent schema exposes a supported subset of Claude agent settings.',
    sdkModule: '@anthropic-ai/claude-agent-sdk',
    comparison: 'fields',
  },
  {
    file: 'packages/server/src/routes/api.artifacts.ts',
    name: 'FileEntry',
    kind: 'independent',
    reason: 'Artifact HTTP response with size and modification time, not Pi file-tree entry.',
  },
  {
    file: 'packages/web/src/experiments/console/primitives/event.ts',
    name: 'ToolCallEvent',
    kind: 'independent',
    reason:
      'Normalized persisted Archon run-event view with result and timestamp, not a Pi extension hook payload.',
  },
  {
    file: 'packages/web/src/experiments/console/primitives/message.ts',
    name: 'Message',
    kind: 'independent',
    reason: 'Archon chat message view from generated API types, not a provider model message.',
  },
  {
    file: 'packages/web/src/experiments/console/primitives/workflow.ts',
    name: 'WorkflowInput',
    kind: 'independent',
    reason: 'Archon authoring input description, not a Claude workflow-tool invocation.',
  },
  {
    file: 'packages/workflows/src/output-ref.ts',
    name: 'JsonValue',
    kind: 'independent',
    reason:
      'Engine-owned JSON value domain for workflow bindings and validation; generic JSON vocabulary, not a provider boundary copy.',
  },
  {
    file: 'packages/workflows/src/schemas/provider-options.ts',
    name: 'SandboxSettings',
    kind: 'boundary',
    reason:
      'SDK-free workflow schema validates known Claude sandbox fields and passes through additional settings.',
    sdkModule: '@anthropic-ai/claude-agent-sdk',
    comparison: 'fields',
  },
  {
    file: 'packages/workflows/src/schemas/effort.ts',
    name: 'EffortLevel',
    kind: 'boundary',
    reason:
      'Derived portable Archon effort ladder includes every Claude effort value and additional provider rungs; workflows stay SDK-free.',
    sdkModule: '@anthropic-ai/claude-agent-sdk',
    comparison: 'sdk-subset',
  },
];
