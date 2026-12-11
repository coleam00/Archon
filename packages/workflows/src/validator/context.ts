import type { ProviderDescriptor, ProviderRegistry } from '@archon/provider-contract';
import type { DagNode, EffortLevel, IncludeDirective, WorkflowDefinition } from '../schemas';
import type { ResolvedAiProfile } from '../model-validation';
import type { ResolutionOrigin } from '../node-model-resolution';
import type { IgnoredFieldContext } from '../dag/provider-resolution';
import type { ValidationConfig, ValidationIssue } from './types';

/** A workflow as the resource pass reads it: its nodes may still hold include directives. */
export type ValidatedWorkflow = Omit<WorkflowDefinition, 'nodes'> & {
  readonly nodes: readonly (DagNode | IncludeDirective)[];
};

/** One `validateWorkflowResources` call: its inputs, and the issues found so far. */
export interface ResourceValidation {
  cwd: string;
  /** Where commands and scripts are read: `config.sourceRoot`, else `cwd`. */
  sourceRoot: string;
  providers: ProviderRegistry;
  config: ValidationConfig | undefined;
  defaultProvider: string | undefined;
  /** Undefined when the tiers/aliases config cannot be built; that error is already an issue. */
  aiProfile: ResolvedAiProfile | undefined;
  /** Bundled, global and installed workflows run on installs whose custom aliases differ. */
  requiresPortableModelRefs: boolean;
  /** Flat command names, for did-you-mean hints. */
  availableCommands: readonly string[];
  /** The workflow-level fields a node inherits that its provider may ignore. */
  workflowOptions: IgnoredFieldContext['workflowOptions'];
  /** The run budget; a `max_spend_usd` needs every provider-invoking node to report cost. */
  budget: ValidatedWorkflow['budget'];
  issues: ValidationIssue[];
}

/** What the run hands a provider for one authored node, as the run resolves it. */
export interface NodeInvocation {
  /** The node the provider runs: the authored node, or a gate's rework turn. */
  node: DagNode;
  provider: string;
  /** The reasoning depth the node asks for: declared, or from its tier. */
  effort: EffortLevel | undefined;
  effortOrigin: ResolutionOrigin;
  /** The `persist_sessions` default the node runs with, as the provider walk reports it. */
  persistSessionsDefault: boolean;
}

/**
 * One node with the provider execution would give it. `invocation` is undefined for a
 * node that reaches no provider, and for one whose provider does not resolve.
 */
export interface NodeValidation {
  node: DagNode;
  invocation: NodeInvocation | undefined;
  /** The registered provider `invocation` names; undefined for an unknown one. */
  descriptor: ProviderDescriptor | undefined;
  capabilities: ProviderDescriptor['capabilities'] | undefined;
}
