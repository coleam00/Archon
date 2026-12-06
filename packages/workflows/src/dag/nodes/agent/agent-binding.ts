import { requireProvider } from '@archon/provider-contract';
import type { IAgentProvider, ProviderCapabilities } from '@archon/provider-contract';
import { DEFAULT_SETTING_SOURCES, parseSettingSources } from '@archon/paths/skills';
import { type NodeExecutionRecord } from '../../../schemas/node-execution';
import { recordNodeState } from '../../../node-event-write';
import { isSourceReadFailure } from '../../../workflow-source';
import type { AgentNode, EffortLevel } from '../../../schemas';
import { readHomeMcpDirectory } from '../../../compiled-command';
import { safeSendMessage, type SendMessageContext } from '../../../platform-messages';
import { type TierName } from '../../../model-validation';
import { getLog } from '../../log';
import { assertNodeSourceReadable, RunSourceUnreadableError } from '../../node-source';
import {
  beginExecution,
  observeNodeCheckout,
  type RunLayersContext,
  type SessionResumeIntent,
} from '../../run-context';
import type { ResumeFork } from '../../resume-lineage';
import { isInsideAny } from '../../checkout-guard';
import {
  resolveNodeMcp,
  resolveNodeSkills,
  type NodeMcpResolution,
  type NodeSkillsResolution,
} from '../../provider-resolution';

/** The provider, model and session an agent attempt was dispatched with. */
export interface AgentBindingRequest {
  stepName: string;
  provider: string;
  reserveBudget: () => Promise<void>;
  resolvedModel: string | undefined;
  resolvedTier: TierName | undefined;
  resolvedEffort: EffortLevel | undefined;
  resumeSessionId: string | undefined;
  resumeIntent: SessionResumeIntent;
  /** The node named by `context: { resume }`, when it resumes one. */
  namedResumeSourceNodeId: string | undefined;
  /** The point a named resume forks, when it forks one. */
  fork: ResumeFork | undefined;
  /** Only inside a loop_group body; tags lifecycle rows with the iteration. */
  iteration: number | undefined;
  nodeContext: SendMessageContext;
}

export interface AgentBinding {
  capabilities: ProviderCapabilities;
  nodeMcp: Exclude<NodeMcpResolution, { kind: 'read_error' }>;
  nodeSkills: NodeSkillsResolution;
  aiClient: IAgentProvider;
  /** The started attempt, already recorded as running. */
  execution: NodeExecutionRecord;
}

/**
 * Binds the node to its provider and MCP servers, reserves budget, and records the attempt as
 * started. An unreadable MCP file inside the workflow source fails the run's source, not the node.
 */
export async function bindAgentNode(
  ctx: RunLayersContext,
  node: AgentNode,
  request: AgentBindingRequest
): Promise<AgentBinding> {
  const { deps, cwd, workflowSourceRoots } = ctx;
  const { stepName, provider } = request;
  const homeMcpDirectory = readHomeMcpDirectory(node);
  const verifiedMcpFiles =
    homeMcpDirectory !== undefined
      ? await assertNodeSourceReadable(workflowSourceRoots, stepName)
      : undefined;
  const descriptor = requireProvider(deps.providers, provider);
  const capabilities = descriptor.capabilities;
  const nodeSkills = resolveNodeSkills(node.skills, capabilities.skills, {
    cwd,
    discovery: descriptor.skillDiscovery,
    env: ctx.config.envVars,
    sources: skillSources(node, capabilities, ctx.config.assistants[provider]),
  });
  const nodeMcp = await resolveNodeMcp(
    node.mcp,
    capabilities,
    cwd,
    homeMcpDirectory,
    verifiedMcpFiles
  );
  if (nodeMcp.kind === 'read_error') {
    const sourceRoot =
      workflowSourceRoots.kind === 'captured'
        ? workflowSourceRoots.anchor.root
        : workflowSourceRoots.globalWorkflows;
    if (
      homeMcpDirectory !== undefined &&
      isInsideAny(nodeMcp.path, [sourceRoot]) &&
      isSourceReadFailure(nodeMcp.error, verifiedMcpFiles)
    ) {
      throw new RunSourceUnreadableError(stepName, nodeMcp.error);
    }
    throw nodeMcp.error;
  }
  await request.reserveBudget();
  const aiClient = deps.getAgentProvider(provider);
  const execution: NodeExecutionRecord = {
    ...beginExecution(ctx, node, {
      provider,
      model: request.resolvedModel,
      tier: request.resolvedTier,
      effort: request.resolvedEffort,
      sessionId: request.resumeSessionId,
      capabilities,
      checkoutStart: await observeNodeCheckout(ctx),
    }),
    diagnostics: {
      ...(request.iteration !== undefined ? { iteration: request.iteration } : {}),
      ...namedSessionDiagnostics(request),
      ...(nodeMcp.kind === 'unavailable' ? { mcpUnavailable: nodeMcp.record } : {}),
      ...skillsDiagnostic(nodeSkills.unavailable),
    },
  };
  getLog().info({ nodeId: node.id, provider }, 'dag_node_started');
  await recordNodeState({ store: deps.store, logDir: ctx.logDir }, execution);
  if (nodeMcp.kind === 'unavailable') {
    const { record, fullPath } = nodeMcp;
    getLog().warn(
      { nodeId: node.id, path: record.path, fullPath, reason: record.reason },
      'dag.mcp_optional_unavailable'
    );
    const why =
      record.reason === 'provider_unsupported'
        ? `provider '${provider}' cannot load MCP servers`
        : (nodeMcp.diagnostic ?? `config file not found at ${fullPath}`);
    await safeSendMessage(
      ctx.platform,
      ctx.conversationId,
      `Node '${node.id}' runs without its optional MCP servers (${record.path}): ${why}.`,
      request.nodeContext
    );
  }
  await reportOptionalSkills(ctx, node.id, provider, nodeSkills.unavailable, request.nodeContext);
  return { capabilities, nodeMcp, nodeSkills, aiClient, execution };
}

function skillsDiagnostic(
  unavailable: NodeSkillsResolution['unavailable']
): { skillsUnavailable: NodeSkillsResolution['unavailable'] } | Record<string, never> {
  return unavailable.length > 0 ? { skillsUnavailable: unavailable } : {};
}

async function reportOptionalSkills(
  ctx: RunLayersContext,
  nodeId: string,
  provider: string,
  unavailable: NodeSkillsResolution['unavailable'],
  nodeContext: SendMessageContext
): Promise<void> {
  if (unavailable.length === 0) return;
  getLog().warn({ nodeId, skills: unavailable }, 'dag.skills_optional_unavailable');
  await safeSendMessage(
    ctx.platform,
    ctx.conversationId,
    optionalSkillsLine(nodeId, provider, unavailable),
    nodeContext
  );
}

function skillSources(
  node: AgentNode,
  capabilities: ProviderCapabilities,
  assistant: unknown
): readonly ('project' | 'user')[] | undefined {
  if (!capabilities.settingSources) return undefined;
  const configured =
    assistant !== null && typeof assistant === 'object' && 'settingSources' in assistant
      ? assistant.settingSources
      : undefined;
  return node.settingSources ?? parseSettingSources(configured) ?? DEFAULT_SETTING_SOURCES;
}

function optionalSkillsLine(
  nodeId: string,
  provider: string,
  unavailable: NodeSkillsResolution['unavailable']
): string {
  const why = (reason: (typeof unavailable)[number]['reason']): string =>
    reason === 'provider_unsupported'
      ? `provider '${provider}' cannot load named skills`
      : 'no SKILL.md in the skill directories this provider searches';
  const reason = unavailable[0]?.reason;
  if (reason !== undefined && unavailable.every(entry => entry.reason === reason)) {
    const names = unavailable.map(entry => entry.name).join(', ');
    return `Node '${nodeId}' runs without its optional skills (${names}): ${why(reason)}.`;
  }
  const parts = unavailable.map(entry => `${entry.name}: ${why(entry.reason)}`).join('; ');
  return `Node '${nodeId}' runs without its optional skills (${parts}).`;
}

/** What a named resume's start record says about the session it continues. */
function namedSessionDiagnostics({
  namedResumeSourceNodeId: source,
  resumeIntent,
  fork,
}: AgentBindingRequest): Partial<NodeExecutionRecord['diagnostics']> {
  if (source === undefined) return {};
  return {
    sessionSourceNodeId: source,
    sessionForkRequested: resumeIntent !== 'owner-continuation',
    ...(fork !== undefined && fork.forkKey !== source ? { sessionForkedNodeId: fork.forkKey } : {}),
    ...(fork !== undefined && fork.dropped.length > 0
      ? { sessionDroppedBranches: [...fork.dropped] }
      : {}),
  };
}
