/**
 * Zod schemas for the workflow engine.
 *
 * All schemas are re-exported from this index.
 * Types are derived from schemas via `z.infer<typeof Schema>` (WorkflowDefinition
 * uses `Omit<z.infer<...>, 'nodes'>` because node parsing happens per-node in loader/node-parse.ts).
 *
 * Import `z` from plain `zod`; name OpenAPI components with `.meta({ id })`.
 */

// Retry configuration
export type { StepRetryConfig } from './retry';

// Loop node configuration
export { loopNodeConfigSchema } from './loop';

// Hooks
export { WORKFLOW_HOOK_EVENTS } from './hooks';
export type { WorkflowNodeHooks } from './hooks';

export { effortLevelSchema, EFFORT_LEVELS } from './effort';
export type { EffortLevel } from './effort';

// Model binding profiles and durable run metadata
export {
  TIER_NAMES,
  tierNameSchema,
  modelAliasPresetSchema,
  rawAliasesConfigSchema,
  rawTiersConfigSchema,
  runModelBindingsMetadataSchema,
  modelRefSchema,
} from './model-binding';
export type {
  TierName,
  WorkflowModelRef,
  ModelAliasPreset,
  RawAliasEntry,
  RawAliasesConfig,
  RawTiersConfig,
  ResolvedRunModelOverrides,
  ResolvedAiProfile,
  RunModelBindingsMetadata,
} from './model-binding';

// Sparse, durable configuration for one workflow invocation
export {
  workflowRunContinuationConfigSchema,
  workflowRunConfigLayerSchema,
  workflowRunConfigMetadataSchema,
} from './run-config';

export {
  preparedWorkflowLaunchSchema,
  resourceStartIntentSchema,
  resourceStartDispositionSchema,
  sourceReceiptInputSchema,
  resourceStartBindingIntentSchema,
} from './resource-start';
export type {
  PreparedWorkflowLaunch,
  ResourceStartIntent,
  ResourceStartDisposition,
  SourceReceiptInput,
  ResourceStartBindingIntent,
} from './resource-start';
export type {
  WorkflowRunConfigLayer,
  WorkflowRunConfigSource,
  WorkflowRunConfigInput,
  WorkflowRunConfigMetadata,
} from './run-config';

// DAG node types
export {
  triggerRuleSchema,
  dagNodeBaseSchema,
  isNodeContextResume,
  isNodeContextSame,
} from './dag-node-base';
export {
  mcpDeclaration,
  skillDeclaration,
  MAX_DURABLE_WAIT_MS,
  dagNodeSchema,
  definedOutputPaths,
  KNOWN_DAG_NODE_KEYS,
  KNOWN_NODE_NESTED_KEYS,
  dagNodeFlatSchema,
  sandboxSettingsSchema,
  agentDefinitionSchema,
} from './dag-node';
export { execNodeSchema } from './exec-node';
export { loopNodeSchema } from './loop-node';
export { approvalOnRejectSchema } from './gate-node';
export { waitConfigSchema, waitUntilTimestampSchema, waitCondition } from './wait-node';
export { composeFanOutNodeSchema } from './include-node';
export { workflowNodeSchema } from './workflow-node';
export {
  INPUT_NAME_SOURCE,
  inputEnvKey,
  bindingDirectiveSchema,
  isBindingDirective,
  isBindingDirectiveShape,
  isTypedOutputsDirective,
} from './node-bindings';
export {
  isAgentNode,
  isExecNode,
  isGateNode,
  isHaltNode,
  isWaitNode,
  isLoopNode,
  isLoopGroupNode,
  isWorkflowNode,
  isComposeFanOutNode,
  isIncludeDirective,
  startsSequentialSession,
} from './node-guards';
export {
  collectLoopBodyNodeIds,
  loopGroupOutputNodes,
  loopGroupSoleTerminalSink,
} from './loop-group-body';
export {
  ignoredFieldsForNode,
  nodeIgnoresField,
  isOutputFormatEnforced,
  BASH_NODE_AI_FIELDS,
  LOOP_NODE_AI_FIELDS,
  LOOP_GROUP_NODE_AI_FIELDS,
  INCLUDE_NODE_IGNORED_FIELDS,
  WAIT_NODE_IGNORED_FIELDS,
  WORKFLOW_NODE_IGNORED_FIELDS,
  GATE_AND_HALT_IGNORED_FIELDS,
} from './node-ignored-fields';
export {
  isPersistableNode,
  nodeUsesPersistedScope,
  runMayPersistSessions,
  persistedSessionHandling,
  sessionCapabilityProblem,
  namedResumeProblem,
} from './node-session-persistence';
export type { TriggerRule, DagNodeBase, NodeContext } from './dag-node-base';
export type {
  NodeMcp,
  NodeSkill,
  LoopGroupNode,
  LoopGroupNodeConfig,
  DagNode,
  SandboxSettings,
  AgentDefinition,
  PiNodeConfig,
  NestedKeySpec,
} from './dag-node';
export type {
  BindingDirective,
  TypedOutputsDirective,
  TypedOutputRecord,
} from './node-bindings';
export type { AgentNode } from './agent-node';
export type { ExecNode } from './exec-node';
export type { LoopNode } from './loop-node';
export type { GateNode, ApprovalOnReject } from './gate-node';
export type { HaltNode } from './halt-node';
export type { WaitConfig, WaitNode, WaitCondition, WorkflowWaitResult } from './wait-node';
export type { IncludeDirective, ComposeFanOutNode } from './include-node';
export type { WorkflowNode, FanOutConfig } from './workflow-node';

// Workflow definition
export {
  webSearchModeSchema,
  workflowRequirementSchema,
  workflowRunBudgetSchema,
  workflowInputSpecSchema,
  workflowBaseSchema,
  workflowDefinitionSchema,
  KNOWN_WORKFLOW_KEYS,
  KNOWN_WORKFLOW_NESTED_KEYS,
  WORKFLOW_ONLY_KEYS,
} from './workflow';
export type {
  WebSearchMode,
  WorkflowRequirement,
  WorkflowRunBudget,
  WorkflowInputSpec,
  WorkflowBase,
  WorkflowDefinition,
  WorkflowResultContract,
} from './workflow';

// Workflow run state
export {
  workflowRunStatusSchema,
  workflowRunOutcomeSchema,
  workflowWaitContextSchema,
  type SessionLineageEntry,
  bodySessionCursorsSchema,
  bodySessionCursorAncestrySchema,
  type BodySessionCursorAncestry,
  scheduledWorkflowResumeSchema,
  skipCauseSchema,
  nodeSkipReasonSchema,
  nodeOutputSchema,
  workflowRunSchema,
  TERMINAL_WORKFLOW_STATUSES,
  RESUMABLE_WORKFLOW_STATUSES,
  isResumableRunStatus,
  isApprovalContext,
  isGateResolved,
  isTerminalRunStatus,
  isLiveRunStatus,
  runAttention,
  isWorkflowWaitContext,
  readWorkflowWaitContext,
  pendingWorkflowWaitDeadline,
  pausedUsageLimitWait,
  workflowWaitStepName,
  isScheduledWorkflowResume,
  readSourceRelease,
  isRunBlockedOnChild,
  readChildBlock,
  isChildBlockReleased,
  suspendReasonSchema,
  isRecognizedSuspendReason,
  SUBRUN_METADATA_KEYS,
  readSubrunMetadata,
  runInputsMetadata,
  subrunSummaryMetadata,
  RUN_METADATA_KEYS,
  readIdentityUnresolved,
  WORKFLOW_SOURCE_METADATA_KEY,
  workflowSourceConfigSchema,
  workflowSourceMetadataSchema,
  readWorkflowSourceState,
  CONTINUATION_METADATA_KEY,
  CONTINUATION_MODES,
  readContinuationMode,
  continuationInheritsEstate,
  EXECUTION_OWNER_METADATA_KEY,
  readExecutionOwner,
  START_EXECUTOR_METADATA_KEY,
  readStartExecutor,
  RUN_DISPATCH_METADATA_KEY,
  readRunDispatchMetadata,
} from './workflow-run';
export type {
  WorkflowRunStatus,
  WorkflowRunOutcome,
  RunCompletedOutcome,
  NodeState,
  SkipCause,
  NodeSkipReason,
  NodeOutput,
  WorkflowRun,
  ArtifactType,
  ApprovalContext,
  WorkflowAttentionWaitContext,
  WorkflowUsageLimitWaitContext,
  WorkflowChildrenWaitContext,
  WorkflowNodeWaitContext,
  WorkflowWaitContext,
  ChildBlock,
  ScheduledWorkflowResume,
  SuspendReason,
  RunTerminalStatus,
  RunResumableStatus,
  LiveRunStatus,
  RunAttention,
  RunAttentionInput,
  RunAttentionUnreadableReason,
  GateAddress,
  LoopGateRunMetadata,
  WorkflowSourceMetadata,
  RunDefinitions,
  BaseRunDefinitions,
  WorkflowSourceConfig,
  ContinuationMode,
  ContinuationMetadata,
  ExecutionOwnerRecord,
  StartExecutorRecord,
  RunDispatchMetadata,
} from './workflow-run';

// Per-node persisted provider sessions
export { workflowNodeSessionSchema, persistScopeKey } from './workflow-node-session';
export type { WorkflowNodeSession } from './workflow-node-session';

// Private provider session handles scoped to one workflow run
export { workflowRunNodeSessionSchema } from './workflow-run-node-session';
export type { WorkflowRunNodeSession } from './workflow-run-node-session';

// Node typed-output artifacts (output_type metadata)
export { nodeArtifactSchema } from './node-artifact';
export type { NodeArtifact, NodeArtifactLoopFrame } from './node-artifact';

// Result types (non-schema hand-written types)
export type {
  LoadCommandResult,
  WorkflowExecutionResult,
  WorkflowLoadError,
  ParsedWorkflowLoadError,
  WorkflowLoadResult,
  GraphPlan,
  ResolvedWorkflow,
  WorkflowSource,
  WorkflowWithSource,
  DeclaredWorkflowConfig,
  WorkflowOrigin,
} from './workflow';

export * from './workflow-run-listing';

export { workflowRunOriginSchema } from './workflow-run';
export {
  PAUSE_CAUSE_METADATA_KEY,
  pauseCauseOfApproval,
  pauseCauseOfWait,
  readPauseCause,
  isOperatorPaused,
  type PauseCause,
} from './pause-cause';
export {
  OPERATOR_PAUSE_METADATA_KEY,
  operatorPause,
  describeOperatorPause,
  operatorPauseSchema,
  readOperatorPauseRecord,
  type OperatorPause,
  type OperatorPauseRecord,
} from './operator-pause';
export type { WorkflowRunOrigin } from './workflow-run';

export * from './workflow-event';

export {
  TOOL_CALL_ATTENTION_METADATA_KEY,
  toolCallAttentionSchema,
  toolCallAttentionArraySchema,
  type ToolCallAttention,
} from './workflow-run';

export type { SessionCursor } from './workflow-run';

export { canSuspend, isInteractiveSink } from './node-suspension';

export {
  packSettingSpecSchema,
  type PackSettingSpec,
  type WorkflowPack,
} from './pack-settings';
