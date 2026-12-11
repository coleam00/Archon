// @archon-test-isolated
import { describe, it, expect, beforeEach, afterEach } from 'bun:test';
import { join } from 'path';
import { tmpdir } from 'os';
import { mkdir, mkdtemp, writeFile } from 'fs/promises';
import { providerRegistry, getProviderCapabilities } from '@archon/providers';
import { removeTempTree } from '@archon/paths/test-utils';
import type {
  DagNode,
  AgentNode,
  LoopGroupNode,
  GateNode,
  IncludeDirective,
  ResolvedWorkflow,
} from '../schemas';
import { dagNodeSchema } from '../schemas';
import { makeTestResolvedWorkflow, runStart } from '../test-utils';
import { parseWorkflow } from '../loader';
import { discoverWorkflows } from '../workflow-discovery';
import { buildAiProfile } from '../model-validation';
import { settlingProvider } from '../test-settling-provider';
import { executeDagWorkflow } from '../dag-executor';
import { collapseWorkflowScope } from '../include/workflow-scope';
import { validateWorkflowResources } from '../validator';
import {
  assertRunCapabilities,
  collectContainerIncompatibleProviders,
  visitProviderInvokingNodes,
  collectStrictSchemaViolations,
  providerInvocation,
  type ProviderInvocation,
} from './capability-preflight';
import type { NodeFate } from './replay-plan';
import {
  createMockDeps,
  createMockStore,
  makeWorkflowRun,
  dagOptions,
  mockClaudeCapabilities,
  mockProviderRegistry,
  mockSendQueryDag,
  minimalConfig,
  ready,
  persistedEvents,
  withProviderCapabilities,
} from './test-utils';

describe('collectContainerIncompatibleProviders', () => {
  const promptNode = (id: string, provider?: string): DagNode =>
    ({
      id,
      kind: 'agent',
      source: { kind: 'inline', prompt: `do ${id}` },
      ...(provider ? { provider } : {}),
    }) as unknown as DagNode;

  it('capability preflight follows the supplied descriptor rather than host registrations', () => {
    const claude = providerRegistry.get('claude');
    if (!claude) throw new Error('test registry must contain Claude');
    const blocked = { ...claude, capabilities: { ...claude.capabilities, containerExec: false } };
    const providers = {
      get: (id: string) => (id === blocked.id ? blocked : undefined),
      list: () => [blocked],
    };
    const nodes = [promptNode('a', 'claude')];
    expect([
      ...collectContainerIncompatibleProviders(providers, nodes, runStart('claude')),
    ]).toEqual(['claude']);
    expect([
      ...collectContainerIncompatibleProviders(providerRegistry, nodes, runStart('claude')),
    ]).toEqual([]);
  });

  it('coordination wrappers do not require a parent default provider', () => {
    const workflow = makeTestResolvedWorkflow({
      name: 'coordination',
      nodes: [
        { id: 'child', workflow: 'deterministic-child' },
        { id: 'fan', include: 'explicit-child', fan_out: { items: '[1, 2]', as: 'item' } },
      ],
    });
    const visited: string[] = [];
    visitProviderInvokingNodes(workflow.nodes, runStart(undefined), (_node, provider) =>
      visited.push(provider)
    );
    expect(visited).toEqual([]);
    expect([
      ...collectContainerIncompatibleProviders(
        providerRegistry,
        workflow.nodes,
        runStart(undefined)
      ),
    ]).toEqual([]);
    visitProviderInvokingNodes(
      [promptNode('explicit', 'codex')],
      runStart(undefined),
      (_node, provider) => visited.push(provider)
    );
    expect(visited).toEqual(['codex']);
  });
});

describe('container preflight provider equivalence with dispatch', () => {
  const aiProfile = buildAiProfile('claude', {
    repoTiers: { medium: { provider: 'codex', model: 'gpt-5.5' } },
    repoAliases: { '@review': { provider: 'claude', model: 'claude-sonnet-4-6' } },
  });
  const agent = (extra: Partial<AgentNode> = {}): AgentNode => ({
    id: 'work',
    kind: 'agent',
    source: { kind: 'inline', prompt: 'Do the work' },
    ...extra,
  });
  const group = (body: DagNode, extra: Partial<LoopGroupNode> = {}): LoopGroupNode => ({
    id: 'group',
    kind: 'loop_group',
    loop_group: {
      max_iterations: 1,
      fresh_context: false,
      nodes: [body],
    },
    ...extra,
  });
  const gate = (extra: Partial<GateNode> = {}): GateNode => ({
    id: 'review',
    kind: 'gate',
    message: 'Approve?',
    decisions: [{ id: 'approve' }, { id: 'reject', rework: { prompt: 'Revise', maxAttempts: 3 } }],
    decisionsAuthored: false,
    captureResponse: false,
    ...extra,
  });
  const cases: { name: string; node: DagNode; workflowProvider: string; provider: string }[] = [
    { name: 'workflow claude', node: agent(), workflowProvider: 'claude', provider: 'claude' },
    { name: 'workflow codex', node: agent(), workflowProvider: 'codex', provider: 'codex' },
    {
      name: 'node override codex',
      node: agent({ provider: 'codex' }),
      workflowProvider: 'claude',
      provider: 'codex',
    },
    {
      name: 'node override claude',
      node: agent({ provider: 'claude' }),
      workflowProvider: 'codex',
      provider: 'claude',
    },
    {
      name: 'tier',
      node: agent({ model: 'medium' }),
      workflowProvider: 'claude',
      provider: 'codex',
    },
    {
      name: 'tier overrides node',
      node: agent({ provider: 'claude', model: 'medium' }),
      workflowProvider: 'claude',
      provider: 'codex',
    },
    {
      name: 'alias',
      node: agent({ model: '@review' }),
      workflowProvider: 'codex',
      provider: 'claude',
    },
    {
      name: 'alias overrides node',
      node: agent({ provider: 'codex', model: '@review' }),
      workflowProvider: 'codex',
      provider: 'claude',
    },
    {
      name: 'literal inherits workflow',
      node: agent({ model: 'literal-model' }),
      workflowProvider: 'codex',
      provider: 'codex',
    },
    {
      name: 'literal preserves node',
      node: agent({ provider: 'claude', model: 'literal-model' }),
      workflowProvider: 'codex',
      provider: 'claude',
    },
    {
      name: 'group provider inheritance',
      node: group(agent(), { provider: 'codex' }),
      workflowProvider: 'claude',
      provider: 'codex',
    },
    {
      name: 'nested group tier inheritance',
      node: group(group(agent(), { id: 'inner' }), { model: 'medium' }),
      workflowProvider: 'claude',
      provider: 'codex',
    },
    {
      name: 'body provider override',
      node: group(agent({ provider: 'codex' })),
      workflowProvider: 'claude',
      provider: 'codex',
    },
    {
      name: 'gate rework',
      node: gate({ provider: 'codex' }),
      workflowProvider: 'claude',
      provider: 'codex',
    },
    {
      name: 'gate rework alias',
      node: gate({ provider: 'codex', model: '@review' }),
      workflowProvider: 'codex',
      provider: 'claude',
    },
    {
      // Discovery collapses the workflow's `provider:` onto the gate; the rework turn
      // keeps it rather than falling back to the default assistant.
      name: 'gate rework under a workflow provider',
      node: collapseWorkflowScope({
        name: 'equivalence',
        description: '',
        provider: 'codex',
        nodes: [gate()],
      }).nodes.find((n): n is GateNode => n.kind === 'gate')!,
      workflowProvider: 'claude',
      provider: 'codex',
    },
  ];

  it.each(cases)('$name', async ({ node, workflowProvider, provider }) => {
    const cwd = join(tmpdir(), `preflight-equivalence-${crypto.randomUUID()}`);
    await mkdir(cwd, { recursive: true });
    try {
      const deps = createMockDeps();
      const dispatched: string[] = [];
      deps.getAgentProvider = selected => {
        dispatched.push(selected);
        return settlingProvider({
          sendQuery: async function* () {
            yield { type: 'agent_message_chunk', text: 'Done' };
            yield { type: 'result', sessionId: 'equivalence-session' };
          },
          checkCredential: async () => ({ state: 'not_checked', source: 'native' }),
          listModels: async () => ({ state: 'unsupported' as const }),
          getType: () => selected,
          getCapabilities: () => getProviderCapabilities(selected),
        });
      };
      const workflowRun = makeWorkflowRun(
        'equivalence',
        node.kind === 'gate'
          ? {
              metadata: {
                approval: {
                  type: 'approval',
                  nodeId: node.id,
                  message: 'Approve?',
                  onRejectPrompt: 'Revise',
                  onRejectMaxAttempts: 3,
                },
                rejection_reason: 'Needs revision',
                rejection_count: 1,
              },
            }
          : {}
      );
      await executeDagWorkflow(
        dagOptions({
          deps,
          cwd,
          workflowRun,
          workflowProvider,
          aiProfile,
          workflow: { name: 'equivalence', nodes: [node] },
        })
      );
      expect([...new Set(dispatched)]).toEqual([provider]);
      const preflightProviders: string[] = [];
      visitProviderInvokingNodes(
        [node],
        runStart(workflowProvider, aiProfile),
        (visited, selected) => {
          if (visited.kind !== 'loop_group') preflightProviders.push(selected);
        }
      );
      expect([...new Set(preflightProviders)]).toEqual([...new Set(dispatched)]);
      const incompatible = dispatched.filter(p => !getProviderCapabilities(p).containerExec);
      expect(
        collectContainerIncompatibleProviders(
          providerRegistry,
          [node],
          runStart(workflowProvider, aiProfile)
        )
      ).toEqual(new Set(incompatible));
    } finally {
      await removeTempTree(cwd);
    }
  });

  it('skips deterministic nodes and gates without rework, and leaves unknown providers to dispatch', () => {
    const nodes: DagNode[] = [
      { id: 'exec', kind: 'exec', runtime: 'sh', script: 'echo hi', provider: 'codex' },
      gate({ provider: 'codex', decisions: [{ id: 'approve' }, { id: 'reject' }] }),
      agent({ provider: 'unknown-provider' }),
    ];
    expect(
      collectContainerIncompatibleProviders(providerRegistry, nodes, runStart('codex', aiProfile))
    ).toEqual(new Set());
  });
});

describe('collectStrictSchemaViolations', () => {
  const agentNode = (id: string, extra: Partial<DagNode> = {}): DagNode =>
    ({
      id,
      kind: 'agent',
      source: { kind: 'inline', prompt: `do ${id}` },
      ...extra,
    }) as unknown as DagNode;

  const looseSchema = {
    type: 'object',
    properties: { ready: { type: 'boolean' }, note: { type: 'string' } },
    required: ['ready'],
  };

  it('flags an agent under Codex workflow-level provider with loose schema', () => {
    const violations = collectStrictSchemaViolations(
      providerRegistry,
      [agentNode('a', { output_format: looseSchema })],
      runStart('codex')
    );
    expect(violations).toHaveLength(1);
    expect(violations[0]).toEqual({
      kind: 'missing-required',
      provider: 'codex',
      nodeId: 'a',
      schemaPath: 'output_format',
      missing: ['note'],
    });
  });

  it('flags a nested bare object with its exact schema path', () => {
    const violations = collectStrictSchemaViolations(
      providerRegistry,
      [
        agentNode('scope', {
          output_format: {
            type: 'object',
            properties: { pr: { type: 'object' } },
            required: ['pr'],
          },
        }),
      ],
      runStart('codex')
    );

    expect(violations).toEqual([
      {
        kind: 'missing-properties',
        provider: 'codex',
        nodeId: 'scope',
        schemaPath: 'output_format.properties.pr',
      },
    ]);
  });

  it('is empty under Claude workflow-level provider', () => {
    const violations = collectStrictSchemaViolations(
      providerRegistry,
      [agentNode('a', { output_format: looseSchema })],
      runStart('claude')
    );
    expect(violations).toEqual([]);
  });

  it('is empty when node pins provider: claude under Codex workflow', () => {
    const violations = collectStrictSchemaViolations(
      providerRegistry,
      [agentNode('a', { output_format: looseSchema, provider: 'claude' })],
      runStart('codex')
    );
    expect(violations).toEqual([]);
  });

  it('flags loop_group body agent under Codex', () => {
    const group = {
      id: 'g',
      kind: 'loop_group',
      loop_group: {
        max_iterations: 1,
        nodes: [agentNode('inner', { output_format: looseSchema })],
      },
    } as unknown as DagNode;
    const violations = collectStrictSchemaViolations(providerRegistry, [group], runStart('codex'));
    expect(violations).toHaveLength(1);
    expect(violations[0].nodeId).toBe('inner');
  });

  it("uses the loop_group's resolved provider as the body default", () => {
    const group = {
      id: 'g',
      kind: 'loop_group',
      provider: 'codex',
      loop_group: {
        max_iterations: 1,
        nodes: [agentNode('inner', { output_format: looseSchema })],
      },
    } as unknown as DagNode;

    const violations = collectStrictSchemaViolations(providerRegistry, [group], runStart('claude'));

    expect(violations).toHaveLength(1);
    expect(violations[0]).toMatchObject({ provider: 'codex', nodeId: 'inner' });
  });

  it('lets a body node override the inherited loop_group provider', () => {
    const group = {
      id: 'g',
      kind: 'loop_group',
      provider: 'codex',
      loop_group: {
        max_iterations: 1,
        nodes: [
          agentNode('inner', {
            provider: 'claude',
            output_format: looseSchema,
          }),
        ],
      },
    } as unknown as DagNode;

    expect(collectStrictSchemaViolations(providerRegistry, [group], runStart('claude'))).toEqual(
      []
    );
  });

  it('skips loop_group inert output_format', () => {
    const group = {
      id: 'g',
      kind: 'loop_group',
      output_format: looseSchema,
      loop_group: { max_iterations: 1, nodes: [] },
    } as unknown as DagNode;
    const violations = collectStrictSchemaViolations(providerRegistry, [group], runStart('codex'));
    expect(violations).toEqual([]);
  });

  it('skips gate nodes with output_format (inert)', () => {
    const gate = {
      id: 'gate',
      kind: 'gate',
      decisions: [{ rework: 'reassess' }],
      output_format: looseSchema,
    } as unknown as DagNode;
    const violations = collectStrictSchemaViolations(providerRegistry, [gate], runStart('codex'));
    expect(violations).toEqual([]);
  });

  it('skips unknown provider gracefully', () => {
    const node = agentNode('a', {
      output_format: looseSchema,
      provider: 'unknown-provider',
    });
    expect(() =>
      collectStrictSchemaViolations(providerRegistry, [node], runStart('unknown-provider'))
    ).not.toThrow();
  });

  it('skips node without output_format entirely', () => {
    const violations = collectStrictSchemaViolations(
      providerRegistry,
      [agentNode('a')],
      runStart('codex')
    );
    expect(violations).toEqual([]);
  });
});

describe('executeDagWorkflow -- strict-schema preflight', () => {
  it.each([undefined, false])(
    'rejects forbidden required fields before any agent starts (additionalProperties %s)',
    async additionalProperties => {
      const cwd = await mkdtemp(join(tmpdir(), 'dag-forbidden-required-'));
      mockSendQueryDag.mockClear();
      try {
        await expect(
          executeDagWorkflow(
            dagOptions({
              deps: createMockDeps(),
              cwd,
              workflow: {
                name: 'forbidden-required',
                nodes: [
                  { id: 'first', kind: 'agent', source: { kind: 'inline', prompt: 'Work' } },
                  {
                    id: 'bad',
                    kind: 'agent',
                    source: { kind: 'inline', prompt: 'Work' },
                    output_format: {
                      type: 'object',
                      properties: { a: { type: 'string' } },
                      required: ['a', 'b'],
                      ...(additionalProperties === undefined ? {} : { additionalProperties }),
                    },
                  },
                ],
              },
              workflowRun: makeWorkflowRun('forbidden-required'),
              workflowProvider: 'codex',
              config: { ...minimalConfig, assistant: 'codex' },
            })
          )
        ).rejects.toThrow(/node 'bad'.*output_format.required.*b.*additionalProperties: false/);
        expect(mockSendQueryDag).not.toHaveBeenCalled();
      } finally {
        await removeTempTree(cwd);
      }
    }
  );

  it('rejects a Codex bare object before sending any query', async () => {
    const testDir = join(
      tmpdir(),
      `dag-strict-schema-${Date.now()}-${Math.random().toString(36).slice(2)}`
    );
    await mkdir(testDir, { recursive: true });
    mockSendQueryDag.mockClear();

    try {
      await expect(
        executeDagWorkflow(
          dagOptions({
            deps: createMockDeps(),
            cwd: testDir,
            workflow: {
              name: 'strict-schema-preflight',
              nodes: [
                {
                  id: 'scope',
                  kind: 'agent',
                  source: { kind: 'inline', prompt: 'Declare the review scope.' },
                  output_format: {
                    type: 'object',
                    properties: { pr: { type: 'object' } },
                    required: ['pr'],
                  },
                },
              ],
            },
            workflowRun: makeWorkflowRun('strict-schema-preflight'),
            workflowProvider: 'codex',
            config: { ...minimalConfig, assistant: 'codex' },
          })
        )
      ).rejects.toThrow(
        /node 'scope', output_format\.properties\.pr is an object schema without 'properties'.*Provider 'codex'/
      );
      expect(mockSendQueryDag).not.toHaveBeenCalled();
    } finally {
      await removeTempTree(testDir);
    }
  });
});

describe('assertRunCapabilities', () => {
  it('admits one-level branches and refuses array intersections before execution', () => {
    const parent = {
      properties: { status: { type: 'string' }, message: { type: 'string' } },
      required: ['status', 'message'],
    };
    for (const keyword of ['oneOf', 'anyOf']) {
      const workflow: Pick<ResolvedWorkflow, 'name' | 'nodes'> = {
        name: 'conditional',
        nodes: [
          {
            id: 'work',
            kind: 'agent',
            source: { kind: 'inline', prompt: 'Work' },
            output_format: {
              ...parent,
              [keyword]: [{ properties: { status: { const: 'success' } } }],
            },
          },
        ],
      };
      expect(() =>
        assertRunCapabilities(providerRegistry, workflow, runStart('codex'), { kind: 'host' })
      ).not.toThrow();
      workflow.nodes[0].output_format = {
        type: 'array',
        items: { properties: { a: {} }, required: ['a'] },
        [keyword]: [{ items: { properties: { b: {} }, required: ['b'] } }],
      };
      expect(() =>
        assertRunCapabilities(providerRegistry, workflow, runStart('codex'), { kind: 'host' })
      ).toThrow('output_format.items');
      expect(() =>
        assertRunCapabilities(providerRegistry, workflow, runStart('claude'), { kind: 'host' })
      ).not.toThrow();
    }
  });

  it('refuses implicit nested objects and strict-mode keywords at launch', () => {
    const implicitObjects = ['oneOf', 'anyOf', 'allOf'].flatMap(keyword =>
      ['parent', 'branch'].flatMap(location =>
        [{ a: true }, {}].map(properties => {
          const nested = { properties, required: Object.keys(properties) };
          return {
            properties: { payload: location === 'parent' ? nested : {} },
            required: ['payload'],
            [keyword]: [{ properties: { payload: location === 'branch' ? nested : {} } }],
          };
        })
      )
    );
    const keywords = [
      { allOf: [{ properties: {} }] },
      { dependentRequired: { status: ['message'] } },
      { dependentSchemas: { status: true } },
      { dependentSchemas: { status: false } },
      { dependentSchemas: { status: {} } },
      { dependentSchemas: {} },
    ];
    for (const output_format of [...implicitObjects, ...keywords]) {
      const workflow: Pick<ResolvedWorkflow, 'name' | 'nodes'> = {
        name: 'unsupported-output',
        nodes: [
          { id: 'work', kind: 'agent', source: { kind: 'inline', prompt: 'Work' }, output_format },
        ],
      };
      expect(() =>
        assertRunCapabilities(providerRegistry, workflow, runStart('codex'), { kind: 'host' })
      ).toThrow(/node 'work'.*output_format.*complete inline oneOf\/anyOf branches/);
      expect(() =>
        assertRunCapabilities(providerRegistry, workflow, runStart('claude'), { kind: 'host' })
      ).not.toThrow();
    }
  });

  it('accepts annotation data and keyword-named properties after preparation', () => {
    const workflow: Pick<ResolvedWorkflow, 'name' | 'nodes'> = {
      name: 'preflight',
      nodes: [
        {
          id: 'work',
          kind: 'agent',
          source: { kind: 'inline', prompt: 'Do the work' },
          output_format: {
            type: 'object',
            properties: { properties: { type: 'string' }, default: { type: 'string' } },
            required: ['properties', 'default'],
            default: {
              properties: { resource: { $id: 'resource.json' } },
              anyOf: [{ properties: { status: { const: 'success' } } }],
            },
          },
        },
      ],
    };
    expect(
      collectStrictSchemaViolations(providerRegistry, workflow.nodes, runStart('codex'))
    ).toEqual([]);
    expect(() =>
      assertRunCapabilities(providerRegistry, workflow, runStart('codex'), { kind: 'host' })
    ).not.toThrow();
  });

  it('refuses unsupported conversion at launch with the node, path and alternative', () => {
    const workflow: Pick<ResolvedWorkflow, 'name' | 'nodes'> = {
      name: 'preflight',
      nodes: [
        {
          id: 'work',
          kind: 'agent',
          source: { kind: 'inline', prompt: 'Do the work' },
          output_format: {
            type: 'object',
            properties: { child: { not: { type: 'string' } } },
            required: ['child'],
          },
        },
      ],
    };
    expect(() =>
      assertRunCapabilities(providerRegistry, workflow, runStart('codex'), { kind: 'host' })
    ).toThrow(
      /node 'work'.*output_format.properties.child.not.*complete inline oneOf\/anyOf branches/
    );
    expect(() =>
      assertRunCapabilities(providerRegistry, workflow, runStart('claude'), { kind: 'host' })
    ).not.toThrow();
  });

  it('names the properties a strict provider needs listed in required', () => {
    const workflow: Pick<ResolvedWorkflow, 'name' | 'nodes'> = {
      name: 'preflight',
      nodes: [
        {
          id: 'work',
          kind: 'agent',
          source: { kind: 'inline', prompt: 'Do the work' },
          output_format: {
            type: 'object',
            properties: { ready: { type: 'boolean' }, note: { type: 'string' } },
            required: ['ready'],
          },
        },
      ],
    };
    const host = { kind: 'host' } as const;
    expect(() =>
      assertRunCapabilities(providerRegistry, workflow, runStart('codex'), host)
    ).toThrow(
      "output_format schema strict-mode violation: workflow 'preflight', node 'work', output_format declares note not in 'required'"
    );
    expect(() =>
      assertRunCapabilities(providerRegistry, workflow, runStart('claude'), host)
    ).not.toThrow();
  });

  it('checks a continued run only on the nodes its replay plan can dispatch', () => {
    const workflow: Pick<ResolvedWorkflow, 'name' | 'nodes'> = {
      name: 'preflight',
      nodes: [
        {
          id: 'work',
          kind: 'agent',
          source: { kind: 'inline', prompt: 'Do the work' },
          skills: ['review'],
        },
      ],
    };
    const host = { kind: 'host' } as const;
    const continued = (fate: NodeFate) => ({
      plan: new Map([['work', fate]]),
      nodeSessionHandles: new Map(),
    });
    expect(() =>
      assertRunCapabilities(providerRegistry, workflow, runStart('codex'), host, continued('reuse'))
    ).not.toThrow();
    expect(() =>
      assertRunCapabilities(
        providerRegistry,
        workflow,
        runStart('codex'),
        host,
        continued('may_run')
      )
    ).toThrow("Node 'work' (provider 'codex') names skills");
  });
});

describe('a node kind that ignores the field it declares', () => {
  it('warns at load and refuses nothing for a Codex loop_group tool restriction', () => {
    const parsed = parseWorkflow(
      `
name: group-restriction
description: a group whose own AI fields are inert
nodes:
  - id: group
    provider: codex
    allowed_tools: [Read]
    agents:
      helper:
        description: d
        prompt: p
    loop_group:
      max_iterations: 1
      until_bash: "true"
      nodes:
        - id: body
          provider: claude
          prompt: work
`,
      'group-restriction.yaml',
      providerRegistry
    );
    expect(parsed.error).toBeNull();
    if (parsed.workflow === null) throw new Error(parsed.error.error);
    expect(parsed.warnings).toContain(
      "Node 'group': 'allowed_tools', 'agents' are not supported on this node type (loop_group) — they are ignored at run time."
    );
    expect(() =>
      assertRunCapabilities(providerRegistry, ready(parsed.workflow), runStart('codex'), {
        kind: 'host',
      })
    ).not.toThrow();
  });

  it('still refuses the same field on a body node that inherits the group provider', () => {
    const parsed = parseWorkflow(
      `
name: group-body-restriction
description: a body node that does apply the restriction
nodes:
  - id: group
    provider: codex
    loop_group:
      max_iterations: 1
      until_bash: "true"
      nodes:
        - id: body
          prompt: work
          allowed_tools: [Read]
`,
      'group-body-restriction.yaml',
      providerRegistry
    );
    expect(parsed.error).toBeNull();
    if (parsed.workflow === null) throw new Error(parsed.error.error);
    expect(() =>
      // Claude at run start, so the body's Codex provider comes from the group alone.
      assertRunCapabilities(providerRegistry, ready(parsed.workflow), runStart('claude'), {
        kind: 'host',
      })
    ).toThrow("Node 'body' (provider 'codex') names allowed_tools/denied_tools");
  });

  // A `loop:` names the same ignored fields a loop_group does, but it calls the provider
  // on every iteration, so a required capability it names must still fail the run before
  // the first one rather than be exempted as inert.
  it('refuses a loop that names a skill its provider cannot load, before its first iteration', async () => {
    const testDir = await mkdtemp(join(tmpdir(), 'dag-loop-capability-'));
    try {
      mockSendQueryDag.mockClear();
      await expect(
        executeDagWorkflow(
          dagOptions({
            deps: createMockDeps(),
            cwd: testDir,
            workflow: {
              name: 'loop-skills',
              nodes: [
                {
                  id: 'grind',
                  kind: 'loop',
                  provider: 'codex',
                  skills: ['required-skill'],
                  loop: {
                    prompt: 'work',
                    fresh_context: false,
                    max_iterations: 3,
                    until_bash: 'false',
                  },
                },
              ],
            },
            workflowRun: makeWorkflowRun('loop-capability'),
          })
        )
      ).rejects.toThrow("Node 'grind' (provider 'codex') names skills");
      expect(mockSendQueryDag).not.toHaveBeenCalled();
    } finally {
      await removeTempTree(testDir);
    }
  });

  // The loader drops `agents:` from the loop it builds, so the declaration has to survive
  // normalization for admission to refuse what the author named.
  it('refuses a loaded loop that names a role its provider cannot start', async () => {
    const testDir = await mkdtemp(join(tmpdir(), 'dag-loaded-loop-agents-'));
    try {
      const parsed = parseWorkflow(
        `
name: loop-agents
description: a loop whose provider cannot start the role it names
nodes:
  - id: grind
    provider: codex
    agents:
      helper:
        description: d
        prompt: p
    loop:
      prompt: work
      max_iterations: 2
      until_bash: "false"
`,
        'loop-agents.yaml',
        providerRegistry
      );
      expect(parsed.error).toBeNull();
      if (parsed.workflow === null) throw new Error(parsed.error.error);
      expect(() =>
        assertRunCapabilities(providerRegistry, ready(parsed.workflow), runStart('codex'), {
          kind: 'host',
        })
      ).toThrow("Node 'grind' (provider 'codex') names agents");
      const issues = await validateWorkflowResources(parsed.workflow, testDir, providerRegistry);
      expect(issues.filter(issue => issue.level === 'error')).toEqual([
        expect.objectContaining({ nodeId: 'grind', field: 'agents' }),
      ]);
    } finally {
      await removeTempTree(testDir);
    }
  });

  it('refuses a loaded loop that names only a tool restriction its provider cannot apply', () => {
    const parsed = parseWorkflow(
      `
name: loop-restriction
description: a loop whose provider cannot apply the restriction it names
nodes:
  - id: grind
    provider: codex
    denied_tools: [WebSearch]
    loop:
      prompt: work
      max_iterations: 2
      until_bash: "false"
`,
      'loop-restriction.yaml',
      providerRegistry
    );
    expect(parsed.error).toBeNull();
    if (parsed.workflow === null) throw new Error(parsed.error.error);
    expect(() =>
      assertRunCapabilities(providerRegistry, ready(parsed.workflow), runStart('codex'), {
        kind: 'host',
      })
    ).toThrow("Node 'grind' (provider 'codex') names allowed_tools/denied_tools");
  });
});

describe('composed fan-out bodies reach the run preflight', () => {
  it('refuses a composed body before the upstream node spends', async () => {
    const testDir = await mkdtemp(join(tmpdir(), 'dag-composed-capability-'));
    try {
      const workflowsDir = join(testDir, '.archon', 'workflows');
      await mkdir(workflowsDir, { recursive: true });
      await writeFile(
        join(workflowsDir, 'restricted-block.yaml'),
        `
name: restricted-block
description: a composed body that restricts the tools its node may use
nodes:
  - id: review
    provider: codex
    prompt: review it
    allowed_tools: [Read]
`
      );
      await writeFile(
        join(workflowsDir, 'composed-parent.yaml'),
        `
name: composed-parent
description: an upstream agent, then a composed fan-out over the restricted block
nodes:
  - id: scout
    prompt: look around
  - id: work
    depends_on: [scout]
    include: restricted-block
    fan_out:
      items: '["a", "b"]'
      as: item
      max_parallel: 1
`
      );
      const discovered = await discoverWorkflows(testDir, {
        providers: providerRegistry,
        loadDefaults: false,
      });
      expect(discovered.errors).toEqual([]);
      const parent = discovered.workflows.find(w => w.workflow.name === 'composed-parent');
      if (!parent) throw new Error('composed-parent was not discovered');

      mockSendQueryDag.mockClear();
      await expect(
        executeDagWorkflow(
          dagOptions({
            deps: createMockDeps(),
            cwd: testDir,
            workflow: parent.workflow,
            workflowRun: makeWorkflowRun('composed-capability'),
          })
        )
      ).rejects.toThrow("Node 'work__review' (provider 'codex') names allowed_tools/denied_tools");
      expect(mockSendQueryDag).not.toHaveBeenCalled();
    } finally {
      await removeTempTree(testDir);
    }
  });
});

describe('the dispatch re-check refuses a composed body the run-start walker cannot see', () => {
  // The parent is built without the include expander, so the run-start walker finds no
  // body to judge and admits the run; the fan-out discovers its target when it dispatches.
  const blocks: Record<string, { refused: boolean; yaml: string }> = {
    'role-block': {
      refused: true,
      yaml: `
name: role-block
description: a composed body that names a role Codex cannot start
nodes:
  - id: review
    provider: codex
    prompt: review it
    agents:
      helper:
        description: d
        prompt: p
`,
    },
    'tools-block': {
      refused: true,
      yaml: `
name: tools-block
description: a composed body that restricts tools Codex cannot restrict
nodes:
  - id: review
    provider: codex
    prompt: review it
    allowed_tools: [Read]
`,
    },
    // The same shape on a provider that honours both, so a refusal above cannot pass
    // because the fan-out never reached its body.
    'claude-block': {
      refused: false,
      yaml: `
name: claude-block
description: a composed body Claude can honour
nodes:
  - id: review
    provider: claude
    prompt: review it
    agents:
      helper:
        description: d
        prompt: p
    allowed_tools: [Read]
`,
    },
  };

  it('queries no provider for a field the body names', async () => {
    const testDir = await mkdtemp(join(tmpdir(), 'dag-dispatch-capability-'));
    try {
      const workflowsDir = join(testDir, '.archon', 'workflows');
      await mkdir(workflowsDir, { recursive: true });
      for (const [name, block] of Object.entries(blocks)) {
        await writeFile(join(workflowsDir, `${name}.yaml`), block.yaml);
      }
      for (const [name, block] of Object.entries(blocks)) {
        mockSendQueryDag.mockClear();
        await executeDagWorkflow(
          dagOptions({
            deps: createMockDeps(),
            cwd: testDir,
            workflow: {
              name: 'composed-dispatch',
              nodes: [
                dagNodeSchema.parse({
                  id: 'work',
                  include: name,
                  fan_out: { items: '["a"]', as: 'item', max_parallel: 1 },
                }),
              ],
            },
            workflowRun: makeWorkflowRun('composed-dispatch'),
          })
        );
        if (block.refused) expect(mockSendQueryDag.mock.calls.length).toBe(0);
        else expect(mockSendQueryDag.mock.calls.length).toBeGreaterThan(0);
      }
    } finally {
      await removeTempTree(testDir);
    }
  });
});

describe('providerInvocation', () => {
  type Kind = (DagNode | IncludeDirective)['kind'];
  // One authored node per kind; the Record type makes a new kind a compile error here too.
  const authored: Record<Kind, unknown> = {
    agent: { id: 'agent', prompt: 'work' },
    exec: { id: 'exec', bash: 'echo' },
    gate: { id: 'gate', approval: { message: 'ok?', on_reject: { prompt: 'fix it' } } },
    halt: { id: 'halt', cancel: 'stop' },
    wait: { id: 'wait', wait: { duration_ms: 10 } },
    loop: { id: 'loop', loop: { prompt: 'work', until_bash: 'true', max_iterations: 2 } },
    loop_group: {
      id: 'loop_group',
      loop_group: {
        max_iterations: 2,
        until_bash: 'true',
        nodes: [{ id: 'body', prompt: 'work' }],
      },
    },
    workflow: { id: 'workflow', workflow: 'child' },
    compose_fan_out: {
      id: 'compose_fan_out',
      include: 'block',
      fan_out: { items: "['a']", as: 'item', max_parallel: 1 },
    },
    include: { id: 'include', include: 'block' },
  };
  const expected: Record<Kind, ProviderInvocation['kind']> = {
    agent: 'invokes',
    loop: 'invokes',
    loop_group: 'group',
    gate: 'gate_rework',
    exec: 'none',
    halt: 'none',
    wait: 'none',
    workflow: 'none',
    compose_fan_out: 'none',
    include: 'none',
  };

  it('selects exactly agent, loop, loop_group and a gate with rework', () => {
    const classified = Object.fromEntries(
      Object.entries(authored).map(([kind, input]) => {
        const node = dagNodeSchema.parse(input);
        expect<string>(node.kind).toBe(kind);
        return [kind, providerInvocation(node).kind];
      })
    );
    expect(classified).toEqual(expected);
  });

  it('gives a gate without rework no provider invocation', () => {
    const gate = dagNodeSchema.parse({ id: 'gate', approval: { message: 'ok?' } });
    expect(providerInvocation(gate)).toEqual({ kind: 'none' });
  });
});

describe('assertRunCapabilities — session capability on the resolved provider', () => {
  // No shipped provider lacks session resume, so `stateless` is Pi without it.
  const pi = providerRegistry.get('pi');
  if (pi === undefined) throw new Error('expected the pi provider');
  const stateless = {
    ...pi,
    id: 'stateless',
    capabilities: { ...pi.capabilities, sessionResume: false, sessionFork: false },
  };
  const registry = {
    get: (id: string) => (id === 'stateless' ? stateless : providerRegistry.get(id)),
    list: () => [...providerRegistry.list(), stateless],
  };
  const aiProfile = buildAiProfile('claude', {
    repoTiers: undefined,
    repoAliases: {
      '@stateless': { provider: 'stateless', model: 'm' },
      '@claude': { provider: 'claude', model: 'sonnet' },
    },
  });
  const assert =
    (nodes: Parameters<typeof makeTestResolvedWorkflow>[0]['nodes'], persist_sessions?: boolean) =>
    () =>
      assertRunCapabilities(
        registry,
        {
          name: 'w',
          nodes: makeTestResolvedWorkflow({ name: 'w', nodes }).nodes,
          persist_sessions,
        },
        runStart('claude', aiProfile),
        { kind: 'host' }
      );

  it('refuses persist_session behind a warmup node when its model ref resolves to a provider without resume', () => {
    expect(
      assert([
        { id: 'warmup', prompt: 'p' },
        {
          id: 'step',
          prompt: 'p',
          model: '@stateless',
          persist_session: true,
          depends_on: ['warmup'],
        },
      ])
    ).toThrow("Node 'step' has persist_session: true but resolved provider 'stateless'");
  });

  it('admits a node whose model ref overrides a declared provider without resume', () => {
    expect(
      assert([
        { id: 'step', prompt: 'p', provider: 'stateless', model: '@claude', persist_session: true },
      ])
    ).not.toThrow();
  });

  it('does not give a loop_group body the workflow-level persist_sessions default', () => {
    const body = [{ id: 'body', prompt: 'p', model: '@stateless' }];
    const group = {
      id: 'group',
      loop_group: { until_bash: 'true', max_iterations: 2, nodes: body },
    };
    expect(assert([group], true)).not.toThrow();
    expect(assert([{ id: 'top', prompt: 'p', model: '@stateless' }], true)).toThrow(
      "Node 'top' has persist_session: true"
    );
  });
});

describe('a run is refused before any node when a composed fan-out body cannot resume', () => {
  let cwd: string;

  beforeEach(async () => {
    cwd = await mkdtemp(join(tmpdir(), 'preflight-compose-'));
  });

  afterEach(async () => {
    await removeTempTree(cwd);
  });

  it('refuses the parent before its upstream node starts', async () => {
    const dir = join(cwd, '.archon', 'workflows');
    await mkdir(dir, { recursive: true });
    await writeFile(
      join(dir, 'block.yaml'),
      'name: block\ndescription: d\nnodes:\n  - id: work\n    prompt: work\n    persist_session: true\n'
    );
    await writeFile(
      join(dir, 'parent.yaml'),
      [
        'name: parent',
        'description: d',
        'nodes:',
        '  - id: list',
        `    bash: echo '["a"]'`,
        '  - id: fan',
        '    include: block',
        '    depends_on: [list]',
        '    fan_out: { items: $list.output, as: item }',
      ].join('\n')
    );
    const registry = withProviderCapabilities(mockProviderRegistry, 'claude', {
      ...mockClaudeCapabilities(),
      sessionResume: false,
      sessionFork: false,
    });
    const catalog = await discoverWorkflows(cwd, { providers: registry, loadDefaults: false });
    const parent = catalog.workflows.find(entry => entry.workflow.name === 'parent');
    if (!parent) throw new Error(`parent not discovered: ${JSON.stringify(catalog.errors)}`);
    const store = createMockStore();

    await expect(
      executeDagWorkflow(
        dagOptions({
          deps: createMockDeps(store, registry),
          cwd,
          workflow: parent.workflow,
          workflowRun: makeWorkflowRun(),
        })
      )
    ).rejects.toThrow('does not support sessionResume');

    expect(persistedEvents(store).some(event => event.event_type === 'node_started')).toBe(false);
  });
});

describe('assertRunCapabilities — a spend ceiling needs every provider to report cost', () => {
  // Codex declares costReporting: false; Claude reports cost.
  const host = { kind: 'host' } as const;
  const assert = (
    nodes: Parameters<typeof makeTestResolvedWorkflow>[0]['nodes'],
    budget: ResolvedWorkflow['budget'] = { max_spend_usd: 5 },
    continuation?: Parameters<typeof assertRunCapabilities>[4],
    workflowProvider = 'claude'
  ) =>
    assertRunCapabilities(
      providerRegistry,
      { name: 'w', nodes: makeTestResolvedWorkflow({ name: 'w', nodes }).nodes, budget },
      runStart(workflowProvider),
      host,
      continuation
    );

  it('refuses a Codex node, naming the node, provider and capability', () => {
    expect(() => assert([{ id: 'work', prompt: 'p', provider: 'codex' }])).toThrow(
      "Workflow declares budget.max_spend_usd, but node 'work' runs on provider 'codex', which does not report cost (costReporting capability)"
    );
  });

  it('refuses a Claude-then-Codex run before the Claude node runs', () => {
    expect(() =>
      assert([
        { id: 'first', prompt: 'p' },
        { id: 'second', prompt: 'p', provider: 'codex', depends_on: ['first'] },
      ])
    ).toThrow("node 'second' runs on provider 'codex'");
  });

  it('refuses a Codex node on a when: branch the run may not take', () => {
    expect(() =>
      assert([{ id: 'maybe', prompt: 'p', provider: 'codex', when: "'a' == 'b'" }])
    ).toThrow("node 'maybe' runs on provider 'codex'");
  });

  it('refuses an approval gate whose rework turn runs on Codex', () => {
    const gate = { id: 'review', approval: { message: 'ok?', on_reject: { prompt: 'fix it' } } };
    expect(() => assert([gate], undefined, undefined, 'codex')).toThrow(
      "node 'review' runs on provider 'codex'"
    );
  });

  it('admits Codex under max_work_units alone, and Claude under max_spend_usd', () => {
    expect(() =>
      assert([{ id: 'work', prompt: 'p', provider: 'codex' }], { max_work_units: 3 })
    ).not.toThrow();
    expect(() => assert([{ id: 'work', prompt: 'p' }])).not.toThrow();
  });

  it('does not judge a Codex node a continued run reuses', () => {
    const nodes = [
      { id: 'done', prompt: 'p', provider: 'codex' },
      { id: 'next', prompt: 'p', depends_on: ['done'] },
    ];
    const continued = (fate: NodeFate) => ({
      plan: new Map<string, NodeFate>([
        ['done', fate],
        ['next', 'run'],
      ]),
      nodeSessionHandles: new Map(),
    });
    expect(() => assert(nodes, undefined, continued('reuse'))).not.toThrow();
    expect(() => assert(nodes, undefined, continued('may_run'))).toThrow("node 'done'");
  });
});

describe('assertRunCapabilities — node maxBudgetUsd needs cost control', () => {
  const assert = (provider: string) => () =>
    assertRunCapabilities(
      providerRegistry,
      {
        name: 'w',
        nodes: makeTestResolvedWorkflow({
          name: 'w',
          nodes: [{ id: 'capped', prompt: 'p', provider, maxBudgetUsd: 1 }],
        }).nodes,
      },
      runStart('claude'),
      { kind: 'host' }
    );

  it('refuses it on a provider that cannot cap spend, and admits it on Claude', () => {
    expect(assert('codex')).toThrow("Node 'capped' (provider 'codex') names maxBudgetUsd");
    expect(assert('pi')).toThrow("Node 'capped' (provider 'pi') names maxBudgetUsd");
    expect(assert('claude')).not.toThrow();
  });
});

describe('executeDagWorkflow — a spend ceiling on Codex is refused before any spend', () => {
  it('makes no provider query and reserves no work unit', async () => {
    const cwd = await mkdtemp(join(tmpdir(), 'dag-spend-ceiling-'));
    mockSendQueryDag.mockClear();
    const store = createMockStore();
    try {
      await expect(
        executeDagWorkflow(
          dagOptions({
            deps: createMockDeps(store),
            cwd,
            workflow: {
              name: 'budgeted',
              budget: { max_spend_usd: 5 },
              nodes: [{ id: 'work', kind: 'agent', source: { kind: 'inline', prompt: 'Work' } }],
            },
            workflowRun: makeWorkflowRun('budgeted'),
            workflowProvider: 'codex',
            config: { ...minimalConfig, assistant: 'codex' },
          })
        )
      ).rejects.toThrow("node 'work' runs on provider 'codex'");
      expect(mockSendQueryDag).not.toHaveBeenCalled();
      expect(persistedEvents(store).map(event => event.event_type)).not.toContain(
        'run_budget_work_unit'
      );
    } finally {
      await removeTempTree(cwd);
    }
  });
});
