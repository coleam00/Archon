/**
 * Workflow and command validation — Level 3 (resource resolution).
 *
 * Levels 1-2 (syntax + structure) are handled by parseWorkflow() in loader.ts.
 * This module adds Level 3: checking that referenced resources actually exist
 * on disk (command files, MCP configs, skill directories).
 *
 * Lives in @archon/workflows (no @archon/core dependency) so both CLI and
 * REST API can use it. This module is the public entry; each resource kind has its own
 * validator in `validator/`.
 */
import { NoDefaultProviderError, type ProviderRegistry } from '@archon/provider-contract';
import { walkProviderInvokingNodes } from './dag/capability-preflight';
import { TierResolutionError } from './model-validation';
import {
  assistantModelDefaults,
  providerConflictMessage,
  resolveWorkflowModelScope,
  type WorkflowModelScope,
} from './node-model-resolution';
import type { DagNode, IncludeDirective } from './schemas';
import { isIncludeDirective } from './schemas';
import { validateProviderCapabilities } from './validator/capabilities';
import { discoverAvailableCommands, validateCommandReferences } from './validator/commands';
import type {
  NodeInvocation,
  NodeValidation,
  ResourceValidation,
  ValidatedWorkflow,
} from './validator/context';
import { validateMcp } from './validator/mcp';
import {
  buildValidationAiProfile,
  validateNodeModel,
  validateWorkflowModel,
} from './validator/models';
import { validateOutputFormat } from './validator/output-format';
import { validateScriptNode } from './validator/scripts';
import { validateShellOutputRefs } from './validator/shell-output-refs';
import { validateSkills } from './validator/skills';
import type { ValidationConfig, ValidationIssue } from './validator/types';
import { validateBundledWorkflowTarget } from './validator/workflow-targets';

export {
  makeWorkflowResult,
  type CommandValidationResult,
  type ScriptValidationResult,
  type ValidationConfig,
  type ValidationIssue,
  type WorkflowValidationResult,
} from './validator/types';
export { validateProjectPackSettings } from './pack-settings';
export { discoverAvailableCommands, validateCommand } from './validator/commands';
export { discoverAvailableScripts, validateScript } from './validator/scripts';

/**
 * Validate a workflow's external resource references (Level 3).
 *
 * Checks that command files, MCP configs, and skill directories actually exist.
 * Call this AFTER parseWorkflow() has passed (Levels 1-2 are prerequisites).
 */
export async function validateWorkflowResources(
  workflow: ValidatedWorkflow,
  cwd: string,
  providers: ProviderRegistry,
  config?: ValidationConfig,
  defaultProvider?: string
): Promise<ValidationIssue[]> {
  const issues: ValidationIssue[] = [];
  const sourceRoot = config?.sourceRoot ?? cwd;
  const availableCommands = await discoverAvailableCommands(sourceRoot, config);
  const validation: ResourceValidation = {
    cwd,
    sourceRoot,
    providers,
    config,
    defaultProvider,
    aiProfile: buildValidationAiProfile(config, defaultProvider, issues),
    requiresPortableModelRefs:
      config?.workflowSource === 'bundled' ||
      config?.workflowSource === 'global' ||
      config?.workflowSource === 'installed',
    availableCommands,
    workflowOptions: {
      fallbackModel: workflow.fallbackModel,
      sandbox: workflow.sandbox,
      webSearchMode: workflow.webSearchMode,
    },
    issues,
  };
  validateWorkflowModel(validation, workflow);
  const invocations = resolveInvocations(validation, workflow);

  const authored = allNodes(workflow.nodes);
  for (const node of authored) {
    // Include directives carry no resources to check — the target workflow is resolved
    // and inlined at DISCOVERY time (see include-expander.ts), so discovery-fed
    // validation (CLI `validate workflows`) sees the already-expanded nodes and checks
    // their commands/mcp/skills normally. POST /api/workflows/validate runs this pass on
    // a single parsed file, so it does reach an unexpanded include: its target's
    // resources are checked when that target is validated itself.
    if (isIncludeDirective(node)) continue;
    await validateNodeResources(
      validation,
      nodeValidation(validation, node, invocations.get(node))
    );
  }

  // A composed fan-out body's nodes are the included block's to check as written; here
  // they are checked only for what their provider, resolved in this workflow, decides.
  const authoredNodes = new Set<DagNode | IncludeDirective>(authored);
  for (const [node, invocation] of invocations) {
    if (!authoredNodes.has(node)) {
      validateProviderCapabilities(validation, nodeValidation(validation, node, invocation));
    }
  }

  return issues;
}

/** Top-level nodes and every loop_group body, in authored order. */
function allNodes(nodes: readonly (DagNode | IncludeDirective)[]): (DagNode | IncludeDirective)[] {
  return nodes.flatMap(node => [
    node,
    ...(node.kind === 'loop_group' ? allNodes(node.loop_group.nodes) : []),
  ]);
}

const PROVIDER_HINT =
  'Run `archon ai default <provider>`, or set `provider:`, a tier, or `@alias`.';

function unsetModelScope(effort: WorkflowModelScope['effort']): WorkflowModelScope {
  return {
    provider: undefined,
    model: undefined,
    preset: undefined,
    tier: undefined,
    effort,
    providerOrigin: 'unset',
  };
}

function recordedModelRefError(error: unknown): boolean {
  return (
    error instanceof TierResolutionError ||
    (error instanceof Error && error.message.startsWith('Unknown alias '))
  );
}

/** The workflow-level scope the run starts from; a broken model ref is already an issue. */
function workflowModelScope(
  validation: ResourceValidation,
  workflow: ValidatedWorkflow,
  models: Readonly<Record<string, string | undefined>>
): WorkflowModelScope {
  const assistant = validation.config?.assistant ?? validation.defaultProvider;
  try {
    return resolveWorkflowModelScope(workflow, assistant, models, validation.aiProfile);
  } catch (error) {
    if (error instanceof NoDefaultProviderError) return unsetModelScope(workflow.effort);
    if (!recordedModelRefError(error)) throw error;
    return resolveWorkflowModelScope(
      { provider: workflow.provider, effort: workflow.effort },
      assistant,
      models,
      validation.aiProfile
    );
  }
}

/**
 * Resolve every provider-invoking node with the walk and chain the run uses, keyed by
 * the authored node. A node whose provider does not resolve gets no entry: a missing
 * provider is reported here, and a broken model ref by `validateNodeModel`.
 */
function resolveInvocations(
  validation: ResourceValidation,
  workflow: ValidatedWorkflow
): Map<DagNode, NodeInvocation> {
  const models = assistantModelDefaults({ assistants: validation.config?.assistants ?? {} });
  const scope = workflowModelScope(validation, workflow, models);
  if (scope.providerConflict) {
    validation.issues.push(
      providerConflictIssue(`Workflow '${workflow.name}'`, scope.providerConflict)
    );
  }
  const invocations = new Map<DagNode, NodeInvocation>();
  walkProviderInvokingNodes(
    workflow.nodes,
    {
      scope,
      assistantModels: models,
      aiProfile: validation.aiProfile,
      persistSessions: workflow.persist_sessions === true,
    },
    ({ node, invoked, resolved, persistSessionsDefault }) => {
      if (!resolved.ok) {
        if (resolved.error instanceof NoDefaultProviderError) {
          validation.issues.push(missingProviderIssue(invoked.id, resolved.error));
        } else if (!recordedModelRefError(resolved.error)) {
          throw resolved.error;
        }
        return;
      }
      const { provider, effort, effortOrigin, providerConflict } = resolved.resolution;
      if (providerConflict) {
        validation.issues.push({
          ...providerConflictIssue(`Node '${invoked.id}'`, providerConflict),
          nodeId: invoked.id,
        });
      }
      if (provider !== undefined) {
        invocations.set(node, {
          node: invoked,
          provider,
          effort,
          effortOrigin,
          persistSessionsDefault,
        });
      } else if (invoked.kind !== 'loop_group') {
        // A group without a provider passes none to its body; each body node reports.
        validation.issues.push(missingProviderIssue(invoked.id, new NoDefaultProviderError()));
      }
    }
  );
  return invocations;
}

function providerConflictIssue(
  subject: string,
  conflict: NonNullable<WorkflowModelScope['providerConflict']>
): ValidationIssue {
  return {
    level: 'warning',
    field: 'provider',
    message: providerConflictMessage(subject, conflict),
    hint: `Remove provider: or set it to '${conflict.resolved}', which the model ref already names`,
  };
}

function missingProviderIssue(nodeId: string, error: NoDefaultProviderError): ValidationIssue {
  return {
    level: 'error',
    field: 'provider',
    nodeId,
    message: error.message,
    hint: PROVIDER_HINT,
  };
}

function nodeValidation(
  validation: ResourceValidation,
  node: DagNode,
  invocation: NodeInvocation | undefined
): NodeValidation {
  const descriptor = invocation ? validation.providers.get(invocation.provider) : undefined;
  return { node, invocation, descriptor, capabilities: descriptor?.capabilities };
}

/** One node's checks, in the order their issues are reported. */
async function validateNodeResources(
  validation: ResourceValidation,
  scope: NodeValidation
): Promise<void> {
  const { node } = scope;
  validateOutputFormat(validation, scope);
  validateNodeModel(validation, node);
  validateBundledWorkflowTarget(validation, node);
  if (!(await validateCommandReferences(validation, node))) return;
  await validateMcp(validation, scope);
  await validateSkills(validation, scope);
  validateProviderCapabilities(validation, scope);
  await validateScriptNode(validation, node);
  validateShellOutputRefs(validation, node);
}
