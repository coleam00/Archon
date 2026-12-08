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
import {
  NoDefaultProviderError,
  type ProviderRegistry,
  UnknownProviderError,
} from '@archon/provider-contract';
import { UserAiPrefsError } from './base-ai-profile';
import { walkProviderInvokingNodes } from './dag/capability-preflight';
import { collapseWorkflowScope } from './include/workflow-scope';
import { isWorkflowScoped, readComposedFanOutBody, readComposedMeta } from './compiled-command';
import { InstallModelError, TierResolutionError, UnknownAliasError } from './model-validation';
import {
  assistantModelDefaults,
  providerConflictKey,
  providerConflictMessage,
  resolveWorkflowModelScope,
  type WorkflowModelScope,
} from './node-model-resolution';
import type { DagNode, IncludeDirective } from './schemas';
import { isIncludeDirective } from './schemas';
import { validateNamedResumes, validateProviderCapabilities } from './validator/capabilities';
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
  validateUserAiPrefs,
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
  authored: ValidatedWorkflow,
  cwd: string,
  providers: ProviderRegistry,
  config?: ValidationConfig,
  defaultProvider?: string
): Promise<ValidationIssue[]> {
  // Judge the graph the run executes: discovery collapses every workflow's own scope onto
  // its nodes before a run starts, so a draft is collapsed the same way here. A
  // discovered workflow is already collapsed, and collapsing it again changes nothing.
  const workflow = collapseWorkflowScope(authored);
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
    // The collapse moved every other workflow-level option onto the nodes.
    workflowOptions: { webSearchMode: workflow.webSearchMode },
    issues,
  };
  validateWorkflowModel(validation, workflow);
  validateUserAiPrefs(validation, workflow);
  const invocations = resolveInvocations(validation, workflow);

  for (const node of allNodes(workflow.nodes)) {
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

  // A composed fan-out body's nodes run in this workflow's scope, so what their model ref
  // and resolved provider decide is checked here, as run start checks it. Their files and
  // commands belong to the included block and are checked when it is validated.
  for (const node of composedBodyNodes(workflow.nodes)) {
    const scope = nodeValidation(validation, node, invocations.get(node));
    validateOutputFormat(validation, scope);
    validateNodeModel(validation, node);
    validateProviderCapabilities(validation, scope);
  }
  validateNamedResumes(validation, workflow.nodes, invocations);

  return issues;
}

/** Every node a composed fan-out runs per instance, through nested groups and fan-outs. */
function composedBodyNodes(nodes: readonly (DagNode | IncludeDirective)[]): DagNode[] {
  return allNodes(nodes).flatMap(node => {
    const body = readComposedFanOutBody(node);
    if (body === undefined) return [];
    return [
      ...allNodes(body).filter((n): n is DagNode => !isIncludeDirective(n)),
      ...composedBodyNodes(body),
    ];
  });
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
const UNINSTALLED_PROVIDER_HINT =
  'Install the provider, or point the tier, `@alias` or `provider:` the node uses at an installed one.';

function unsetModelScope(): WorkflowModelScope {
  return {
    provider: undefined,
    model: undefined,
    preset: undefined,
    tier: undefined,
    effort: undefined,
    providerOrigin: 'unset',
  };
}

function recordedModelRefError(error: unknown): boolean {
  return (
    error instanceof TierResolutionError ||
    error instanceof UserAiPrefsError ||
    error instanceof UnknownAliasError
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
    if (error instanceof NoDefaultProviderError) return unsetModelScope();
    if (error instanceof InstallModelError) {
      pushInstallModelIssue(validation, error);
      return workflowModelScope(validation, workflow, { ...models, [error.provider]: undefined });
    }
    if (!recordedModelRefError(error)) throw error;
    // The broken ref is the authored workflow `model:`, already an issue; resolve without it.
    return resolveWorkflowModelScope({}, assistant, models, validation.aiProfile);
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
  const workflowConflict = scope.providerConflict;
  if (workflowConflict) {
    validation.issues.push(providerConflictIssue(`Workflow '${workflow.name}'`, workflowConflict));
  }
  const invocations = new Map<DagNode, NodeInvocation>();
  walkProviderInvokingNodes(
    workflow.nodes,
    {
      scope,
      assistantModels: models,
      aiProfile: validation.aiProfile,
      providers: validation.providers,
      persistSessions: workflow.persist_sessions === true,
    },
    ({ node, invoked, resolved, persistSessionsDefault }) => {
      if (!resolved.ok) {
        if (resolved.error instanceof NoDefaultProviderError) {
          const error = new NoDefaultProviderError(validation.providers);
          validation.issues.push(missingProviderIssue(invoked.id, error, 'error', PROVIDER_HINT));
        } else if (resolved.error instanceof UnknownProviderError) {
          // A warning, not an error: a workflow may be written before its provider is
          // installed, and the builder must still save it. A run and a dry run refuse it.
          validation.issues.push(
            missingProviderIssue(invoked.id, resolved.error, 'warning', UNINSTALLED_PROVIDER_HINT)
          );
        } else if (resolved.error instanceof InstallModelError) {
          pushInstallModelIssue(validation, resolved.error);
        } else if (!recordedModelRefError(resolved.error)) {
          throw resolved.error;
        }
        return;
      }
      const { provider, effort, effortOrigin, providerConflict } = resolved.resolution;
      // A node repeating the workflow-level conflict inherited it; the run warns once.
      if (
        providerConflict &&
        (!workflowConflict ||
          providerConflictKey(providerConflict) !== providerConflictKey(workflowConflict))
      ) {
        pushNodeProviderConflict(validation, { node, invoked }, providerConflict);
      }
      if (provider !== undefined) {
        invocations.set(node, {
          node: invoked,
          provider,
          effort,
          effortOrigin,
          persistSessionsDefault,
        });
      }
    }
  );
  return invocations;
}

/**
 * A node's provider conflict, reported where its author wrote it. One the collapse pushed
 * belongs to the included workflow that declared `provider:` and `model:` together, and
 * is reported once at that workflow's level; any other is the node's own.
 */
function pushNodeProviderConflict(
  validation: ResourceValidation,
  { node, invoked }: { node: DagNode; invoked: DagNode },
  conflict: NonNullable<WorkflowModelScope['providerConflict']>
): void {
  const origin = isWorkflowScoped(invoked, 'provider') ? readComposedMeta(node)?.origin : undefined;
  if (origin === undefined) {
    validation.issues.push({
      ...providerConflictIssue(`Node '${invoked.id}'`, conflict),
      nodeId: invoked.id,
    });
    return;
  }
  const issue = providerConflictIssue(`Workflow '${origin}'`, conflict);
  if (
    validation.issues.some(found => found.nodeId === undefined && found.message === issue.message)
  )
    return;
  validation.issues.push(issue);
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

/** The install model is a config fault, not a node's: it is reported once per workflow. */
function pushInstallModelIssue(validation: ResourceValidation, error: InstallModelError): void {
  if (validation.issues.some(issue => issue.message === error.message)) return;
  validation.issues.push({
    level: 'error',
    field: 'model',
    message: error.message,
    hint: `Define it with \`archon ai alias set\` or \`archon ai tier set\`, or set assistants.${error.provider}.model to a model name.`,
  });
}

function missingProviderIssue(
  nodeId: string,
  error: Error,
  level: ValidationIssue['level'],
  hint: string
): ValidationIssue {
  return {
    level,
    field: 'provider',
    nodeId,
    message: error.message,
    hint,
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
