import { beforeAll, describe, expect, test } from 'bun:test';
import { providerRegistry } from '@archon/providers';
import { registerBuiltinProviders } from '@archon/providers/in-process';
import { UserAiPrefsError } from '../base-ai-profile';
import { collapseWorkflowScope } from '../include/workflow-scope';
import { resolveWorkflow } from '../graph-plan';
import type { ResolvedWorkflow } from '../schemas';
import { makeTestResolvedWorkflow, makeTestWorkflow } from '../test-utils';
import { validateWorkflowResources, type ValidationConfig } from '../validator';

beforeAll(() => {
  registerBuiltinProviders();
});

type TestWorkflow = Omit<Parameters<typeof makeTestWorkflow>[0], 'name'> & { model?: string };

const validate = (workflow: ResolvedWorkflow, config: ValidationConfig) =>
  validateWorkflowResources(workflow, import.meta.dir, providerRegistry, {
    loadDefaultCommands: false,
    assistant: 'claude',
    ...config,
  });

describe("the validating user's AI preferences", () => {
  // Codex rejects an object schema without properties; Claude accepts it. So the
  // output_format issue says which provider the tier resolved to.
  const strictIssues = async (userAiPrefs: ValidationConfig['userAiPrefs']) => {
    const workflow = makeTestResolvedWorkflow({
      name: 'w',
      nodes: [
        {
          id: 'ask',
          prompt: 'hi',
          model: 'large',
          output_format: { type: 'object' },
        },
      ],
    });
    const issues = await validate(workflow, {
      userAiPrefs,
      tiers: { small: { provider: 'claude', model: 'haiku' } },
    });
    return issues.filter(issue => issue.field === 'output_format');
  };

  test('the stored default provider and tiers win over the install config', async () => {
    expect(await strictIssues({})).toEqual([]);
    expect(await strictIssues({ defaultProvider: 'codex' })).not.toEqual([]);
    expect(
      await strictIssues({ tiers: { large: { provider: 'codex', model: 'gpt-5.5' } } })
    ).not.toEqual([]);
  });

  test('a binding whose provider is not installed refuses only the node that uses it', async () => {
    const error = new UserAiPrefsError({ uninstalled: '@retired' }, new Error('not installed'));
    const workflow = makeTestResolvedWorkflow({
      name: 'w',
      nodes: [
        { id: 'fine', prompt: 'hi', model: '@fine' },
        { id: 'broken', prompt: 'hi', model: '@retired' },
      ],
    });
    const issues = await validate(workflow, {
      userAiPrefs: {
        aliases: {
          '@fine': { provider: 'claude', model: 'opus' },
          '@retired': { provider: 'secret-provider', model: 'm' },
        },
        unusable: { '@retired': error },
      },
    });
    expect(issues.filter(issue => issue.level === 'error')).toEqual([
      {
        level: 'error',
        nodeId: 'broken',
        field: 'model',
        message: error.problem,
        hint: error.fixes[0],
      },
    ]);
  });

  test('a default that cannot be used refuses only the node that resolves through it', async () => {
    const error = new UserAiPrefsError('default provider or model', new Error('not installed'));
    const workflow = makeTestResolvedWorkflow({
      name: 'w',
      nodes: [
        { id: 'fine', prompt: 'hi', model: '@fine' },
        { id: 'broken', prompt: 'hi', model: 'large' },
      ],
    });
    const issues = await validate(workflow, {
      userAiPrefs: {
        aliases: { '@fine': { provider: 'claude', model: 'opus' } },
        unusableDefault: error,
      },
    });
    expect(issues.filter(issue => issue.level === 'error')).toEqual([
      {
        level: 'error',
        nodeId: 'broken',
        field: 'model',
        message: error.problem,
        hint: error.fixes[0],
      },
    ]);
  });

  const refusedNodes = async (definition: TestWorkflow) => {
    const error = new UserAiPrefsError('unreadable', new Error('read failed'));
    // Validated as discovery hands it over: the workflow's scope collapsed onto its nodes.
    const workflow = resolveWorkflow(
      collapseWorkflowScope(makeTestWorkflow({ ...definition, name: 'w' }))
    );
    return (await validate(workflow, { userAiPrefs: error }))
      .filter(issue => issue.level === 'error' && issue.message.includes(error.problem))
      .map(issue => issue.nodeId);
  };

  test.each<[string, TestWorkflow, string[]]>([
    [
      'a workflow-level tier no AI node uses',
      { model: 'large', nodes: [{ id: 'shell', bash: 'true' }] },
      [],
    ],
    [
      'a workflow-level tier every AI node overrides',
      {
        model: 'large',
        nodes: [{ id: 'ask', prompt: 'hi', provider: 'claude', model: 'sonnet' }],
      },
      [],
    ],
    [
      'a workflow-level tier one AI node inherits',
      {
        model: 'large',
        nodes: [
          { id: 'ask', prompt: 'hi' },
          { id: 'pinned', prompt: 'hi', model: 'sonnet' },
        ],
      },
      ['ask'],
    ],
    [
      'a child run beside a literal model',
      {
        nodes: [
          { id: 'ask', prompt: 'hi', model: 'sonnet' },
          { id: 'child', workflow: 'other' },
        ],
      },
      ['child'],
    ],
  ])('unusable preferences refuse only what a run would: %s', async (_case, workflow, refused) => {
    expect(await refusedNodes(workflow)).toEqual(refused);
  });
});
