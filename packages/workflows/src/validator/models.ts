import { collapseWorkflowScope } from '../include/workflow-scope';
import { nodesNeedingUserAiPrefs } from '../run-preflight';
import type { DagNode } from '../schemas';
import { buildBaseAiProfile, UserAiPrefsError } from '../base-ai-profile';
import { isAliasRef, resolveModelRef } from '../model-validation';
import type { ResolvedAiProfile } from '../model-validation';
import type { ResourceValidation, ValidatedWorkflow } from './context';
import type { ValidationConfig, ValidationIssue } from './types';

const MODEL_CONFIG_HINT =
  'Fix tiers/aliases in .archon/config.yaml, with `archon ai tier set`, or in the console AI Settings panel';

/** The tiers/aliases profile model refs resolve against; a broken config is an issue. */
export function buildValidationAiProfile(
  config: ValidationConfig | undefined,
  defaultProvider: string | undefined,
  issues: ValidationIssue[]
): ResolvedAiProfile | undefined {
  try {
    return buildBaseAiProfile(config?.userAiPrefs ?? {}, {
      assistant: config?.assistant ?? defaultProvider,
      tiers: config?.tiers,
      aliases: config?.aliases,
    });
  } catch (error) {
    issues.push({
      level: 'error',
      field: 'model',
      message: (error as Error).message,
      hint: `${MODEL_CONFIG_HINT} — or use literal provider model strings.`,
    });
    return undefined;
  }
}

/**
 * Report each node a run would refuse because the user's preferences could not be used. The
 * run's own walk decides, over the collapsed definition a run starts from.
 */
export function validateUserAiPrefs(
  { config, defaultProvider, aiProfile, issues }: ResourceValidation,
  workflow: ValidatedWorkflow
): void {
  const error = aiProfile?.userPrefsError;
  if (!aiProfile || !error) return;
  const needing = nodesNeedingUserAiPrefs(
    collapseWorkflowScope({ ...workflow, nodes: [...workflow.nodes] }),
    { assistant: config?.assistant ?? defaultProvider, assistants: config?.assistants ?? {} },
    aiProfile
  );
  for (const nodeId of needing) {
    issues.push({
      level: 'error',
      nodeId,
      field: 'model',
      message: error.problem,
      hint: error.fix,
    });
  }
}

function validateModelRef(
  validation: ResourceValidation,
  ref: NonNullable<DagNode['model']>,
  nodeId?: string
): void {
  if (!validation.aiProfile) return;
  try {
    resolveModelRef(validation.aiProfile, ref);
  } catch (error) {
    // Whether a run needs this ref is `validateUserAiPrefs`' to say.
    if (error instanceof UserAiPrefsError) return;
    validation.issues.push({
      level: 'error',
      ...(nodeId !== undefined ? { nodeId } : {}),
      field: 'model',
      message: (error as Error).message,
      hint: `${MODEL_CONFIG_HINT} — or use a literal provider model string.`,
    });
  }
}

/** Check the workflow-level model ref. */
export function validateWorkflowModel(
  validation: ResourceValidation,
  workflow: ValidatedWorkflow
): void {
  const { config } = validation;
  if (validation.requiresPortableModelRefs && isAliasRef(workflow.model)) {
    validation.issues.push({
      level: 'error',
      field: 'model',
      message: `Workflow '${workflow.name}' uses custom model alias '${workflow.model}', which is not portable for ${config?.workflowSource} workflows`,
      hint: "Use small, medium, large, a literal provider model string, or a preference list that ends in one, such as ['@reviewer', medium].",
    });
  }
  if (workflow.model) validateModelRef(validation, workflow.model);
}

export function validateNodeModel(validation: ResourceValidation, node: DagNode): void {
  if (!('model' in node) || !node.model) return;
  if (validation.requiresPortableModelRefs && isAliasRef(node.model)) {
    validation.issues.push({
      level: 'error',
      nodeId: node.id,
      field: 'model',
      message: `Node '${node.id}' uses custom model alias '${node.model}', which is not portable for ${validation.config?.workflowSource} workflows`,
      hint: "Use small, medium, large, a literal provider model string, or a preference list that ends in one, such as ['@reviewer', medium].",
    });
  }
  validateModelRef(validation, node.model, node.id);
}
