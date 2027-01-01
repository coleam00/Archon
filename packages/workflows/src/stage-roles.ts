/**
 * The roles a stage's nodes name, and what each resolves to for a start with a given config.
 * A role is a node's `model:` that names an `@alias`. Everything here is the walk to those
 * nodes; the profile, the scope and each node's model come from what a start and
 * `workflow dry-run` resolve with, so this read cannot answer otherwise than they do.
 *
 * It calls no provider and writes nothing.
 */
import { getArchonConfigPath } from '@archon/paths/archon-paths';
import {
  NoDefaultProviderError,
  type ProviderRegistry,
  requireProvider,
} from '@archon/provider-contract';
import { z } from 'zod';
import {
  buildBaseAiProfile,
  type UserAiPrefsError,
  type UserAiPrefsLayer,
} from './base-ai-profile';
import { type ProviderInvokingNode, walkProviderInvokingNodes } from './dag/capability-preflight';
import { providerInvocation } from './dag/provider-invocation';
import type { WorkflowConfig } from './deps';
import { isAliasRef, isTierName, selectModelRef } from './model-validation';
import { findTierPreset } from './model-tiers';
import { assistantModelDefaults, resolveWorkflowModelScope } from './node-model-resolution';
import { applyWorkflowRunConfigLayer } from './run-config';
import type { DagNode, ResolvedWorkflow } from './schemas';
import {
  modelBindingLayerSchema,
  type ResolvedAiProfile,
  type WorkflowModelRef,
} from './schemas/model-binding';
import type { WorkflowRunConfigLayer } from './schemas/run-config';

export const stageRoleSchema = z.object({
  /** The aliases in the order the node names them: it runs on the first one that is set. */
  names: z.array(z.string()),
  /** The tier or model id it runs on when none is set; null when the node names none. */
  fallback: z.string().nullable(),
});
export type StageRole = z.infer<typeof stageRoleSchema>;

export const resolvedStageRoleSchema = stageRoleSchema.extend({
  resolution: z.union([
    z.object({
      provider: z.string(),
      model: z.string(),
      /**
       * What the model came from: one of `names`, the fallback, or the other tier an unset
       * fallback tier resolves through.
       */
      uses: z.string(),
      /** The layer that set `uses`; null when it is a model id, which the workflow sets itself. */
      setBy: modelBindingLayerSchema.nullable(),
    }),
    /** Why a start would refuse the node. */
    z.object({ problem: z.string() }),
  ]),
});
export type ResolvedStageRole = z.infer<typeof resolvedStageRoleSchema>;

/** One registered rule that starts a stage, with what the stage's roles resolve to for it. */
export const stageRuleSchema = z.object({
  /** The name the pack gives the rule, or the binding id of one no pack wrote. */
  rule: z.string(),
  file: z.string(),
  /** The stage it starts, by `name`. */
  starts: z.string(),
  /** The run config its starts launch with (`launch.configSource`), or null for none. */
  configSource: z.string().nullable(),
  /** The user its starts run as, whose own AI settings are the `user` layer. */
  runAsUserId: z.string(),
  roles: z.array(resolvedStageRoleSchema),
  /** Why the rule's roles cannot be resolved; `roles` is then empty. */
  problems: z.array(z.string()),
});
export type StageRule = z.infer<typeof stageRuleSchema>;

/** The role a `model:` value names, or undefined for a plain tier or model id. */
function roleOf(model: WorkflowModelRef | undefined): StageRole | undefined {
  if (Array.isArray(model)) return { names: model.slice(0, -1), fallback: selectModelRef(model) };
  return typeof model === 'string' && isAliasRef(model)
    ? { names: [model], fallback: null }
    : undefined;
}

function ownRole(node: Pick<DagNode, 'model'>): StageRole[] {
  const role = roleOf(node.model);
  return role === undefined ? [] : [role];
}

/** `entries` with each distinct one once, in first-seen order. */
function distinct<Entry>(entries: readonly Entry[]): Entry[] {
  return [...new Map(entries.map(entry => [JSON.stringify(entry), entry])).values()];
}

/** The distinct roles the nodes name, in loop groups and composed fan-out bodies too. */
export function stageRoles(nodes: readonly DagNode[]): StageRole[] {
  return distinct(
    nodes.flatMap(node => {
      const invocation = providerInvocation(node);
      switch (invocation.kind) {
        case 'none':
          return [];
        case 'composed':
          return stageRoles(invocation.body);
        case 'group':
          return [...ownRole(invocation.node), ...stageRoles(invocation.node.loop_group.nodes)];
        case 'invokes':
          return ownRole(invocation.node);
      }
    })
  );
}

/**
 * What each role of `workflow` resolves to for a fresh start with these layers: the file
 * config, the run-as user's preferences and the run config. Two nodes that name one role
 * and resolve alike are one entry.
 * @throws what building a start's profile throws, for a binding no node could use.
 */
export function resolveStageRoles(
  providers: ProviderRegistry,
  workflow: ResolvedWorkflow,
  fileConfig: WorkflowConfig,
  userPrefs: UserAiPrefsLayer | UserAiPrefsError,
  runLayer: WorkflowRunConfigLayer | undefined
): ResolvedStageRole[] {
  const aiProfile = buildBaseAiProfile(userPrefs, fileConfig, runLayer);
  const config = applyWorkflowRunConfigLayer(fileConfig, runLayer);
  const assistantModels = assistantModelDefaults(config);
  const scope = resolveWorkflowModelScope(workflow, config.assistant, assistantModels, aiProfile);
  const roles: ResolvedStageRole[] = [];
  walkProviderInvokingNodes(
    workflow.nodes,
    { scope, assistantModels, aiProfile, providers, persistSessions: false },
    ({ node, resolved }) => {
      const role = roleOf(node.model);
      if (role !== undefined && node.model !== undefined)
        roles.push({
          ...role,
          resolution: resolutionOf(providers, aiProfile, node.model, resolved),
        });
    }
  );
  return distinct(roles);
}

/** The walk's own resolution of a node whose `model:` is `model`, with what set it. */
function resolutionOf(
  providers: ProviderRegistry,
  profile: ResolvedAiProfile,
  model: WorkflowModelRef,
  resolved: ProviderInvokingNode['resolved']
): ResolvedStageRole['resolution'] {
  try {
    if (!resolved.ok) throw resolved.error;
    const { provider } = resolved.resolution;
    // The walk exempts a group, which calls no provider itself; its body runs on this one.
    if (provider === undefined) throw new NoDefaultProviderError(getArchonConfigPath(), providers);
    requireProvider(providers, provider);
    const ref = selectModelRef(model, profile);
    const uses = (isTierName(ref) && findTierPreset(profile, ref)?.matchedTier) || ref;
    return {
      provider,
      // A model id is its own model; an alias or tier gives its preset's.
      model: resolved.resolution.model ?? ref,
      uses,
      setBy: profile.setBy?.[uses] ?? null,
    };
  } catch (error) {
    return { problem: (error as Error).message };
  }
}
