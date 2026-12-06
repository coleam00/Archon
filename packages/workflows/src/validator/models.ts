import type { DagNode } from '../schemas';
import { buildAiProfile, isAliasRef, resolveModelRef } from '../model-validation';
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
    return buildAiProfile(config?.assistant ?? defaultProvider, {
      repoTiers: config?.tiers,
      repoAliases: config?.aliases,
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

function validateModelRef(
  validation: ResourceValidation,
  ref: NonNullable<DagNode['model']>,
  nodeId?: string
): void {
  if (!validation.aiProfile) return;
  try {
    resolveModelRef(validation.aiProfile, ref);
  } catch (error) {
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
