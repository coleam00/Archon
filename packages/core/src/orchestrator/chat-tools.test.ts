import { describe, test, expect } from 'bun:test';
import { makeTestWorkflowWithSource } from '@archon/workflows/test-utils';
import type { Codebase } from '../types';
import { buildInvokeWorkflowTool, type ChatLaunch } from './chat-tools';

function makeCodebase(name: string): Codebase {
  return {
    id: `id-${name}`,
    name,
    repository_url: null,
    default_cwd: `/repos/${name}`,
    storage_key: null,
    default_branch: null,
    ai_assistant_type: 'claude',
    kind: 'repo',
    commands: {},
    created_at: new Date(),
    updated_at: new Date(),
  };
}

describe('invoke_workflow', () => {
  const workflows = [
    makeTestWorkflowWithSource({ name: 'archon-ship' }),
    makeTestWorkflowWithSource({ name: 'archon-plan' }),
  ];
  const codebases = [makeCodebase('owner/my-app')];

  function build(): { tool: ReturnType<typeof buildInvokeWorkflowTool>; launches: ChatLaunch[] } {
    const launches: ChatLaunch[] = [];
    const tool = buildInvokeWorkflowTool({
      workflows,
      listCodebaseClaims: () => Promise.resolve(codebases),
      onLaunch: launch => {
        launches.push(launch);
        return null;
      },
    });
    return { tool, launches };
  }

  test('an unknown workflow lists the available names and queues nothing', async () => {
    const { tool, launches } = build();
    const out = await tool.handler({ workflow: 'ship', project: 'owner/my-app', prompt: 'x' });
    expect(out).toBe('No workflow named "ship". Available: archon-ship, archon-plan');
    expect(launches).toEqual([]);
  });

  test('an unknown project lists the registered projects and queues nothing', async () => {
    const { tool, launches } = build();
    const out = await tool.handler({ workflow: 'archon-ship', project: 'other', prompt: 'x' });
    expect(out).toBe('No registered project matches "other". Registered projects: owner/my-app');
    expect(launches).toEqual([]);
  });

  test('an unexpected project lookup failure reaches the provider failure channel', async () => {
    const tool = buildInvokeWorkflowTool({
      workflows,
      listCodebaseClaims: async () => {
        throw new Error('registry unavailable');
      },
      onLaunch: () => {
        throw new Error('must not launch');
      },
    });
    await expect(
      tool.handler({ workflow: 'archon-ship', project: 'my-app', prompt: 'go' })
    ).rejects.toThrow('registry unavailable');
  });

  test('an empty prompt is refused', async () => {
    const { tool, launches } = build();
    const out = await tool.handler({ workflow: 'archon-ship', project: 'my-app', prompt: '  ' });
    expect(out).toBe('invoke_workflow: prompt is required.');
    expect(launches).toEqual([]);
  });

  test('the exact name queues the launch, and the prompt is kept verbatim', async () => {
    const { tool, launches } = build();
    const prompt = 'Fix the "login" bug in C:\\Users\\me';
    const out = await tool.handler({ workflow: 'archon-ship', project: 'owner/my-app', prompt });
    expect(out).toContain('Queued archon-ship on owner/my-app');
    expect(launches).toHaveLength(1);
    expect(launches[0]?.entry.workflow.name).toBe('archon-ship');
    expect(launches[0]?.codebase.name).toBe('owner/my-app');
    expect(launches[0]?.prompt).toBe(prompt);
    expect(launches[0]?.inputs).toEqual({});
  });
});

describe('invoke_workflow project references', () => {
  const workflows = [makeTestWorkflowWithSource({ name: 'archon-ship' })];

  function build(codebases: readonly Codebase[]): {
    tool: ReturnType<typeof buildInvokeWorkflowTool>;
    launches: ChatLaunch[];
  } {
    const launches: ChatLaunch[] = [];
    const tool = buildInvokeWorkflowTool({
      workflows,
      listCodebaseClaims: () => Promise.resolve(codebases),
      onLaunch: launch => {
        launches.push(launch);
        return null;
      },
    });
    return { tool, launches };
  }
  const acmeWeb = makeCodebase('acme/web');
  const webTools = makeCodebase('web-tools');

  test.each(['web', 'ACME/WEB', ' acme/web '])(
    '%s matches no project and nothing is queued',
    async project => {
      const { tool, launches } = build([acmeWeb, webTools]);
      const out = await tool.handler({ workflow: 'archon-ship', project, prompt: 'go' });
      expect(out).toStartWith(`No registered project matches "${project}"`);
      expect(launches).toEqual([]);
    }
  );

  test.each([
    ['acme/web', 'id-acme/web'],
    ['web-tools', 'id-web-tools'],
    ['id-web-tools', 'id-web-tools'],
  ])('%s queues on its own project', async (project, id) => {
    const { tool, launches } = build([acmeWeb, webTools]);
    await tool.handler({ workflow: 'archon-ship', project, prompt: 'go' });
    expect(launches.map(launch => launch.codebase.id)).toEqual([id]);
  });

  test('a shared name is refused with both candidates and nothing is queued', async () => {
    const twin = { ...makeCodebase('acme/web'), id: 'id-twin', default_cwd: '/repos/twin' };
    const { tool, launches } = build([acmeWeb, twin]);
    const out = await tool.handler({ workflow: 'archon-ship', project: 'acme/web', prompt: 'go' });
    expect(out).toContain('id-acme/web (/repos/acme/web)');
    expect(out).toContain('id-twin (/repos/twin)');
    expect(out).toContain('Nothing was launched');
    expect(launches).toEqual([]);
  });
});

describe('invoke_workflow declared inputs', () => {
  const workflow = makeTestWorkflowWithSource({
    name: 'release',
    inputs: {
      base_branch: { required: true, description: 'Branch to release from' },
      style: { default: 'normal' },
    },
  });

  function build(): { tool: ReturnType<typeof buildInvokeWorkflowTool>; launches: ChatLaunch[] } {
    const launches: ChatLaunch[] = [];
    const tool = buildInvokeWorkflowTool({
      workflows: [workflow],
      listCodebaseClaims: () => Promise.resolve([makeCodebase('owner/my-app')]),
      onLaunch: launch => {
        launches.push(launch);
        return null;
      },
    });
    return { tool, launches };
  }
  const call = { workflow: 'release', project: 'owner/my-app', prompt: 'Cut the release' };

  test('a missing required input is named with its description and nothing is queued', async () => {
    const { tool, launches } = build();
    const out = await tool.handler(call);
    expect(out).toBe(
      "release needs input 'base_branch' (Branch to release from). Ask the user for it, then call invoke_workflow again with inputs. Nothing was launched."
    );
    expect(launches).toEqual([]);
  });

  test('an undeclared input is named alongside the declared ones and nothing is queued', async () => {
    const { tool, launches } = build();
    const out = await tool.handler({ ...call, inputs: '{"base_branch":"dev","stlye":"x"}' });
    expect(out).toContain("does not declare input 'stlye'");
    expect(out).toContain('Declared inputs: base_branch, style.');
    expect(launches).toEqual([]);
  });

  test.each([['not json'], ['["dev"]'], ['{"base_branch":1}'], [{ base_branch: 'dev' }]])(
    'malformed inputs %p are refused and nothing is queued',
    async inputs => {
      const { tool, launches } = build();
      const out = await tool.handler({ ...call, inputs });
      expect(out).toBe(
        'invoke_workflow: inputs must be a JSON object mapping input names to string values. Nothing was launched.'
      );
      expect(launches).toEqual([]);
    }
  );

  test('valid inputs are queued with the launch and echoed to the agent', async () => {
    const { tool, launches } = build();
    const out = await tool.handler({ ...call, inputs: '{"style":"loud","base_branch":"dev"}' });
    expect(out).toContain(
      'Queued release on owner/my-app with inputs: base_branch=dev, style=loud.'
    );
    expect(launches[0]?.inputs).toEqual({ base_branch: 'dev', style: 'loud' });
  });
});

test('invoke_workflow resolves a project registered after the tool was built', async () => {
  const registered: Codebase[] = [];
  const launches: ChatLaunch[] = [];
  const tool = buildInvokeWorkflowTool({
    workflows: [makeTestWorkflowWithSource({ name: 'archon-ship' })],
    listCodebaseClaims: () => Promise.resolve(registered),
    onLaunch: launch => {
      launches.push(launch);
      return null;
    },
  });
  registered.push(makeCodebase('fresh-app'));
  const out = await tool.handler({ workflow: 'archon-ship', project: 'fresh-app', prompt: 'x' });
  expect(out).toContain('Queued archon-ship on fresh-app');
  expect(launches[0]?.codebase.name).toBe('fresh-app');
});

test('a project whose stored path is not absolute is refused with its repair, and another still launches', async () => {
  const launches: ChatLaunch[] = [];
  const tool = buildInvokeWorkflowTool({
    workflows: [makeTestWorkflowWithSource({ name: 'archon-ship' })],
    listCodebaseClaims: () =>
      Promise.resolve([
        { ...makeCodebase('broken'), default_cwd: 'code/broken' },
        makeCodebase('good'),
      ]),
    onLaunch: launch => {
      launches.push(launch);
      return null;
    },
  });
  const launch = (project: string) =>
    tool.handler({ workflow: 'archon-ship', project, prompt: 'x' });
  const refused = await launch('broken');
  expect(refused).toContain('archon project move --project broken');
  expect(refused).toEndWith('Nothing was launched.');
  expect(launches).toEqual([]);
  expect(await launch('good')).toContain('Queued archon-ship on good');
});

test('an include-only block is refused and nothing is queued', async () => {
  const launches: ChatLaunch[] = [];
  const tool = buildInvokeWorkflowTool({
    workflows: [
      makeTestWorkflowWithSource({
        name: 'review-cycle',
        inputs: { implementor: { session: true } },
      }),
    ],
    listCodebaseClaims: () => Promise.resolve([makeCodebase('my-app')]),
    onLaunch: launch => {
      launches.push(launch);
      return null;
    },
  });
  const out = await tool.handler({ workflow: 'review-cycle', project: 'my-app', prompt: 'review' });
  expect(out).toMatch(/session input 'implementor'.*must be included/);
  expect(launches).toEqual([]);
});

test('the prompt fills the message input: only the given inputs are queued, and giving both is refused', async () => {
  const launches: ChatLaunch[] = [];
  const tool = buildInvokeWorkflowTool({
    workflows: [
      makeTestWorkflowWithSource({
        name: 'fix',
        inputs: { task: { required: true, from: 'message' }, style: {} },
      }),
    ],
    listCodebaseClaims: () => Promise.resolve([makeCodebase('my-app')]),
    onLaunch: launch => {
      launches.push(launch);
      return null;
    },
  });
  const call = { workflow: 'fix', project: 'my-app', prompt: 'the bug' };
  expect(await tool.handler({ ...call, inputs: '{"task":"other"}' })).toContain('gives both');
  expect(launches).toEqual([]);
  // The dispatch sends the prompt as the message beside these, so `task` must not be here.
  await tool.handler({ ...call, inputs: '{"style":"terse"}' });
  expect(launches[0]).toMatchObject({ prompt: 'the bug', inputs: { style: 'terse' } });
  expect(launches[0]?.inputs).not.toHaveProperty('task');
});
