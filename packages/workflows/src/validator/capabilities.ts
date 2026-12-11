import { collectNamedResumeProblems } from '../dag/capability-preflight';
import {
  type DagNode,
  type IncludeDirective,
  isNodeContextSame,
  sessionCapabilityProblem,
} from '../schemas';
import {
  type IgnoredField,
  type ScopedCapability,
  ignoredFieldsMessage,
  ignoredNodeFields,
  scopedCapabilityField,
  scopedCapabilityMismatchMessage,
  unsupportedScopedCapabilities,
} from '../dag/provider-resolution';
import { readComposedMeta, readWorkflowScopedFields } from '../compiled-command';
import { findSimilar } from '../utils/fuzzy-match';
import { spendCeilingCapabilityProblem } from '../run-budget';
import type { NodeInvocation, NodeValidation, ResourceValidation } from './context';
import type { ValidationIssue } from './types';

type ProviderCapabilities = NonNullable<NodeValidation['capabilities']>;

const SCOPED_CAPABILITY_HINT: Record<ScopedCapability, (provider: string) => string> = {
  mcp: () =>
    'Remove the mcp field, declare it optional (optional: true), or switch to a provider whose mcp capability is true',
  skills: provider =>
    provider === 'codex'
      ? 'Remove the skills field and invoke an installed Codex skill explicitly in the command or prompt with $skill-name'
      : 'Remove the required skills, declare them optional ({ name, optional: true }), or switch to a provider whose skills capability is true',
  plugins: () =>
    'Remove the plugins field or switch to a provider whose plugins capability is true',
  nativeTools: () =>
    'Remove the tools field or switch to a provider whose nativeTools capability is true',
  toolRestrictions: () =>
    'Remove allowed_tools/denied_tools from the node or switch to a provider whose toolRestrictions capability is true',
  agents: () => 'Remove the agents field or switch to a provider whose agents capability is true',
  costControl: () =>
    'Remove maxBudgetUsd or switch to a provider whose costControl capability is true; for a run-wide ceiling use budget.max_spend_usd on a provider that reports cost',
};

/** Where to change an ignored field, by where the node got it. */
function ignoredFieldHint({ field, source }: IgnoredField): string {
  switch (source) {
    case 'node':
      return `Remove ${field} from the node or switch to a provider that supports it`;
    case 'workflow':
      return `${field} is set at workflow level; remove it there or switch to a provider that supports it`;
    case 'model ref':
      return `${field} comes from the node's tier or alias; change that tier or alias, or switch to a provider that supports it`;
    case 'config':
      return `${field} comes from the install's config; the provider runs without it`;
  }
}

/**
 * A workflow-level field a provider ignores is the finding of the workflow that set it,
 * reported once per provider that ignores it, however many of its nodes run there. A
 * field the collapse pushed onto a node an include brought in names the included
 * workflow. Any other (`webSearchMode`, which never travels) is the validated workflow's.
 */
function pushWorkflowIgnoredField(
  validation: ResourceValidation,
  { node, invocation }: { node: DagNode; invocation: NodeInvocation },
  field: string
): void {
  const { provider } = invocation;
  const pushed = readWorkflowScopedFields(invocation.node).some(scoped => scoped === field);
  const origin = pushed ? readComposedMeta(node)?.origin : undefined;
  const set =
    origin === undefined ? `Workflow-level ${field}` : `${field} set by workflow '${origin}'`;
  const message = `${set} is ignored where it runs on ${provider}, which doesn't support it.`;
  if (validation.issues.some(issue => issue.nodeId === undefined && issue.message === message))
    return;
  validation.issues.push({
    level: 'warning',
    field,
    message,
    hint: ignoredFieldHint({ field, source: 'workflow' }),
  });
}

/**
 * What the run decides about the node's provider, reported before it runs: named
 * capabilities the provider cannot load fail the run, and fields it does not support
 * are ignored with a warning. Both come from the run's own decisions.
 */
export function validateProviderCapabilities(
  validation: ResourceValidation,
  { node, capabilities, invocation }: NodeValidation
): void {
  if (!invocation || !capabilities) return;
  const { issues } = validation;
  const nodeId = invocation.node.id;
  for (const capability of unsupportedScopedCapabilities(invocation.node, capabilities)) {
    issues.push({
      level: 'error',
      nodeId,
      field: scopedCapabilityField(capability),
      hint: SCOPED_CAPABILITY_HINT[capability](invocation.provider),
      message: scopedCapabilityMismatchMessage([
        { nodeId, provider: invocation.provider, capabilities: [capability] },
      ]),
    });
  }
  // Named by the authored node, as run start names it: a gate, not its rework turn.
  const spendProblem = spendCeilingCapabilityProblem(
    validation.budget,
    node.id,
    invocation.provider,
    capabilities
  );
  if (spendProblem !== undefined) {
    issues.push({
      level: 'error',
      nodeId: node.id,
      field: 'budget',
      message: spendProblem,
      hint: 'Run the node on a provider whose costReporting capability is true, or drop budget.max_spend_usd and keep budget.max_work_units',
    });
  }
  const session = sessionCapabilityProblem(
    node,
    invocation.persistSessionsDefault,
    invocation.provider,
    capabilities
  );
  if (session) {
    issues.push({
      level: session.level,
      nodeId: node.id,
      field: isNodeContextSame(node.context) ? 'context' : 'persist_session',
      message: session.message,
    });
  }
  const ignored = ignoredNodeFields(invocation.node, invocation.provider, capabilities, {
    effort: invocation.effort,
    effortOrigin: invocation.effortOrigin,
    workflowOptions: validation.workflowOptions,
    envVars: validation.config?.env,
  });
  for (const entry of ignored) {
    if (entry.source === 'workflow') {
      pushWorkflowIgnoredField(validation, { node, invocation }, entry.field);
      continue;
    }
    issues.push({
      level: 'warning',
      nodeId,
      field: entry.field,
      message: ignoredFieldsMessage(nodeId, invocation.provider, [entry.field]),
      hint: ignoredFieldHint(entry),
    });
  }
  if (capabilities.toolRestrictions && capabilities.knownToolNames?.length) {
    validateToolNames(validation, node, invocation.provider, capabilities);
  }
}

/**
 * A `context.resume` consumer that cannot fork its source's session on the providers the
 * run resolves, reported on the consumer with the message its dispatch would throw.
 */
export function validateNamedResumes(
  validation: ResourceValidation,
  nodes: readonly (DagNode | IncludeDirective)[],
  invocations: ReadonlyMap<DagNode, NodeInvocation>
): void {
  const providerOf = (node: DagNode) => invocations.get(node)?.provider;
  const problems = collectNamedResumeProblems(nodes, validation.providers, {
    consumer: ({ consumer }) => providerOf(consumer.node),
    source: ({ source }) => {
      const provider = source === undefined ? undefined : providerOf(source.node);
      return provider === undefined ? [] : [provider];
    },
  });
  for (const { nodeId, message } of problems) {
    validation.issues.push({
      level: 'error',
      nodeId,
      field: 'context',
      message,
      hint: 'Make the source and this node resolve to the same provider (provider:, a tier or an @alias), or use a provider with sessionFork',
    });
  }
}

/**
 * Warn on tool names outside the provider's audited built-in vocabulary
 * (#2084): the SDK matches names as opaque strings, so a misspelled or
 * stale name (e.g. `Task` after the Claude SDK renamed it to `Agent`)
 * is a silent no-op at runtime. Warning-level only — MCP tool names and
 * tools added by a newer SDK can't be proven invalid, so this must
 * never hard-fail validation. Providers without a declared vocabulary
 * skip the check entirely.
 */
function validateToolNames(
  validation: ResourceValidation,
  node: DagNode,
  provider: string,
  capabilities: ProviderCapabilities
): void {
  const toolLists = [
    ['allowed_tools', 'allowed_tools' in node ? node.allowed_tools : undefined],
    ['denied_tools', 'denied_tools' in node ? node.denied_tools : undefined],
  ] as const;
  for (const [field, entries] of toolLists) {
    for (const entry of entries ?? []) {
      const issue = toolNameIssue(node.id, entry, field, provider, capabilities);
      if (issue !== undefined) validation.issues.push(issue);
    }
  }
}

function toolNameIssue(
  nodeId: string,
  entry: string,
  field: 'allowed_tools' | 'denied_tools',
  provider: string,
  capabilities: ProviderCapabilities
): ValidationIssue | undefined {
  const known = capabilities.knownToolNames ?? [];
  // Permission-rule specifiers wrap a base name: `Bash(git:*)` → `Bash`.
  const base = entry.split('(')[0].trim();
  // MCP tool names (mcp__server, mcp__server__tool, mcp__server__*)
  // are dynamic per-install — never flag them.
  if (base === '' || base.startsWith('mcp__') || known.includes(base)) return undefined;

  const renamed = capabilities.renamedTools?.[base];
  if (renamed !== undefined) {
    return {
      level: 'warning',
      nodeId,
      field,
      message: `Tool '${base}' was renamed to '${renamed}' in the ${provider} SDK — the old name is silently ignored at runtime`,
      hint: `Replace '${base}' with '${renamed}' in ${field}`,
      suggestions: [renamed],
    };
  }

  const similar = findSimilar(base, [...known]);
  const issue: ValidationIssue = {
    level: 'warning',
    nodeId,
    field,
    message: `Unknown tool '${base}' for provider '${provider}' — unrecognized names are silently ignored at runtime`,
    hint: 'Use a built-in tool name, or the mcp__<server>__<tool> form for MCP tools',
  };
  if (similar.length > 0) {
    issue.hint = `Did you mean: ${similar.map(s => `'${s}'`).join(', ')}? (MCP tools use the mcp__<server>__<tool> form)`;
    issue.suggestions = similar;
  }
  return issue;
}
