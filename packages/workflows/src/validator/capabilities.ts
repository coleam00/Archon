import type { DagNode } from '../schemas';
import {
  type ScopedCapability,
  ignoredFieldsMessage,
  ignoredNodeFields,
  scopedCapabilityMismatchMessage,
  unsupportedScopedCapabilities,
} from '../dag/provider-resolution';
import { findSimilar } from '../utils/fuzzy-match';
import type { NodeValidation, ResourceValidation } from './context';
import type { ValidationIssue } from './types';

type ProviderCapabilities = NonNullable<NodeValidation['capabilities']>;

const SCOPED_CAPABILITY_ISSUE: Record<ScopedCapability, { field: string; hint: string }> = {
  mcp: {
    field: 'mcp',
    hint: 'Remove the mcp field, declare it optional (optional: true), or switch to a provider whose mcp capability is true',
  },
  skills: {
    field: 'skills',
    hint: 'Remove the required skills, declare them optional ({ name, optional: true }), or switch to a provider whose skills capability is true. Codex invokes an installed skill in the command or prompt with $skill-name',
  },
  plugins: {
    field: 'plugins',
    hint: 'Remove the plugins field or switch to a provider whose plugins capability is true',
  },
  nativeTools: {
    field: 'tools',
    hint: 'Remove the tools field or switch to a provider whose nativeTools capability is true',
  },
};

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
      ...SCOPED_CAPABILITY_ISSUE[capability],
      message: scopedCapabilityMismatchMessage([
        { nodeId, provider: invocation.provider, capabilities: [capability] },
      ]),
    });
  }
  const ignored = ignoredNodeFields(invocation.node, invocation.provider, capabilities, {
    effort: invocation.effort,
    workflowOptions: validation.workflowOptions,
    envVars: validation.config?.env,
  });
  for (const field of ignored) {
    issues.push({
      level: 'warning',
      nodeId,
      field,
      message: ignoredFieldsMessage(nodeId, invocation.provider, [field]),
      hint: `Remove ${field} or switch to a provider that supports it`,
    });
  }
  if (capabilities.toolRestrictions && capabilities.knownToolNames?.length) {
    validateToolNames(validation, node, invocation.provider, capabilities);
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
