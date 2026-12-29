import { userAiPrefsRefusals } from '../run-preflight';
import type { DagNode, ResolvedWorkflow } from '../schemas';
import { isWorkflowScoped, readComposedMeta } from '../compiled-command';
import { readAuthoredWorkflowModel } from '../node-model-resolution';
import { buildBaseAiProfile, UserAiPrefsError } from '../base-ai-profile';
import { isAliasRef, resolveModelRef } from '../model-validation';
import type { ResolvedAiProfile } from '../model-validation';
import type { ResourceValidation } from './context';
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
 * Report each node a run would refuse because the user's preferences cannot be used. The
 * run's own walk decides, over the collapsed definition `validateWorkflowResources` judges.
 */
export function validateUserAiPrefs(
  { config, defaultProvider, aiProfile, issues }: ResourceValidation,
  workflow: ResolvedWorkflow
): void {
  if (!aiProfile) return;
  const refusals = userAiPrefsRefusals(
    workflow,
    { assistant: config?.assistant ?? defaultProvider, assistants: config?.assistants ?? {} },
    aiProfile
  );
  for (const { nodeId, error } of refusals) {
    issues.push({
      level: 'error',
      nodeId,
      field: 'model',
      message: error.problem,
      hint: error.fixes.join(' '),
    });
  }
}

/** Where a model ref was written: on a node, or at the level of a named workflow. */
type ModelRefOwner = { nodeId: string } | { workflow: string };

/**
 * Check one model ref where its author wrote it: portable when the workflow source needs
 * that, and resolvable. A workflow-level ref is reported once, however many nodes carry it.
 */
function validateModelRef(
  validation: ResourceValidation,
  ref: NonNullable<DagNode['model']>,
  owner: ModelRefOwner
): void {
  const subject = 'nodeId' in owner ? `Node '${owner.nodeId}'` : `Workflow '${owner.workflow}'`;
  const push = (issue: Omit<ValidationIssue, 'level' | 'field' | 'nodeId'>): void => {
    if ('nodeId' in owner) {
      validation.issues.push({ level: 'error', nodeId: owner.nodeId, field: 'model', ...issue });
      return;
    }
    if (
      validation.issues.some(found => found.nodeId === undefined && found.message === issue.message)
    )
      return;
    validation.issues.push({ level: 'error', field: 'model', ...issue });
  };
  if (validation.requiresPortableModelRefs && isAliasRef(ref)) {
    push({
      message: `${subject} uses custom model alias '${ref}', which is not portable for ${validation.config?.workflowSource} workflows`,
      hint: "Use small, medium, large, a literal provider model string, or a preference list that ends in one, such as ['@reviewer', medium].",
    });
  }
  if (!validation.aiProfile) return;
  try {
    resolveModelRef(validation.aiProfile, ref);
  } catch (error) {
    // Whether a run needs this ref is `validateUserAiPrefs`' to say.
    if (error instanceof UserAiPrefsError) return;
    const message = (error as Error).message;
    push({
      // A workflow-level ref names its workflow: an included one is not the one validated.
      message: 'workflow' in owner ? `${subject}: ${message}` : message,
      hint: `${MODEL_CONFIG_HINT} — or use a literal provider model string.`,
    });
  }
}

/** Check the workflow-level model ref as the author wrote it, once, at workflow level. */
export function validateWorkflowModel(
  validation: ResourceValidation,
  workflow: ResolvedWorkflow
): void {
  const { model } = readAuthoredWorkflowModel(workflow);
  if (model) validateModelRef(validation, model, { workflow: workflow.name });
}

/**
 * Check a node's model ref where its author wrote it: on the node, or, for one the
 * collapse pushed, at the level of the workflow that declared it. This workflow's own is
 * checked by `validateWorkflowModel`; an included workflow's is reported under its name.
 */
export function validateNodeModel(validation: ResourceValidation, node: DagNode): void {
  if (!('model' in node) || !node.model) return;
  if (!isWorkflowScoped(node, 'model')) {
    validateModelRef(validation, node.model, { nodeId: node.id });
    return;
  }
  const origin = readComposedMeta(node)?.origin;
  if (origin !== undefined) validateModelRef(validation, node.model, { workflow: origin });
}
