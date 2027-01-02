// @archon-test-isolated
/**
 * Pack settings at the run boundary: a run of a packaged workflow knows its pack, its
 * `$INPUTS` are layered from the pack's declaration, the project's settings file, the
 * workflow's own defaults and the supplied inputs, and the result is fixed on the run row
 * when the run starts. Driven through real discovery, the real executor and the
 * in-memory store.
 */
import { makeProvider, makeDeps, makePlatform } from './child-runs/test-utils';
import { InMemoryStore } from './child-runs/test-store';
import { settlingProvider } from './test-settling-provider';
import { describe, it, expect, beforeEach, afterEach, mock } from 'bun:test';
import { mkdir, writeFile } from 'fs/promises';
import { removeTempTree } from '@archon/paths/test-utils';
import { join } from 'path';
import { tmpdir } from 'os';
import { executeWorkflow } from './executor';
import { resolveWorkflow } from './graph-plan';
import { hydrateResumableRun } from './run-resume';
import { discoverWorkflows } from './workflow-discovery';
import type { WorkflowDeps } from './deps';
import type { IWorkflowStore } from './store';
import { readSuppliedRunInputs, type WorkflowRun } from './schemas/workflow-run';
import type { ResolvedWorkflow } from './schemas/workflow';

let cwd: string;
const originalArchonHome = process.env.ARCHON_HOME;

beforeEach(async () => {
  cwd = join(tmpdir(), `packset-${Date.now()}-${Math.random().toString(36).slice(2)}`);
  await mkdir(join(cwd, '.archon', 'workflows'), { recursive: true });
  process.env.ARCHON_HOME = join(cwd, 'home');
});

afterEach(async () => {
  await removeTempTree(cwd);
  if (originalArchonHome === undefined) delete process.env.ARCHON_HOME;
  else process.env.ARCHON_HOME = originalArchonHome;
});

/** A packaged workflow at `.archon/workflows/<pack>/<name>/<name>.yaml`. */
async function writePackWorkflow(pack: string, name: string, yaml: string): Promise<void> {
  const dir = join(cwd, '.archon', 'workflows', pack, name);
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, `${name}.yaml`), yaml);
}

async function writePackDeclaration(pack: string, yaml: string): Promise<void> {
  await mkdir(join(cwd, '.archon', 'workflows', pack, '.pack'), { recursive: true });
  await writeFile(join(cwd, '.archon', 'workflows', pack, '.pack', 'pack.yaml'), yaml);
}

async function writeProjectSettings(pack: string, yaml: string): Promise<void> {
  await mkdir(join(cwd, '.archon', 'packs'), { recursive: true });
  await writeFile(join(cwd, '.archon', 'packs', `${pack}.yaml`), yaml);
}

async function discover(name: string): Promise<ResolvedWorkflow> {
  const result = await discoverWorkflows(cwd, { loadDefaults: false });
  const wf = result.workflows.find(w => w.workflow.name === name);
  if (!wf) throw new Error(`workflow ${name} not found: ${JSON.stringify(result.errors)}`);
  return wf.workflow;
}

function recordingDeps(store: IWorkflowStore): { deps: WorkflowDeps; prompts: string[] } {
  const prompts: string[] = [];
  const provider = {
    ...makeProvider(),
    sendQuery: mock(function* (prompt: string) {
      prompts.push(prompt);
      yield { type: 'agent_message_chunk', text: 'ai-output' };
      yield { type: 'result', sessionId: 'sess', cost: 0.01, tokens: { input: 7, output: 3 } };
    }),
  };
  return {
    deps: {
      ...makeDeps(store),
      getAgentProvider: mock(() =>
        settlingProvider(provider)
      ) as unknown as WorkflowDeps['getAgentProvider'],
    },
    prompts,
  };
}

function runNamed(store: InMemoryStore, name: string): WorkflowRun | undefined {
  return [...store.runs.values()].find(r => r.workflow_name === name);
}

function nodeOutput(store: InMemoryStore, runId: string | undefined, step: string): string {
  const event = store.events.find(
    e => e.workflow_run_id === runId && e.event_type === 'node_completed' && e.step_name === step
  );
  return String(event?.data?.node_output);
}

function dispatchOf(run: WorkflowRun | undefined): Record<string, unknown> | undefined {
  return run?.metadata?.dispatch as Record<string, unknown> | undefined;
}

describe('a packaged run reads its pack settings as $INPUTS', () => {
  it('layers pack default < workflow default < project file < supplied input, and records the pack', async () => {
    await writePackDeclaration(
      'alpha',
      `
inputs:
  only_pack:
    default: from-pack
  project_set:
    default: from-pack
  workflow_set:
    default: from-pack
  supplied:
    default: from-pack
  workflow_only:
    default: from-pack
`
    );
    await writeProjectSettings(
      'alpha',
      `
settings:
  project_set: from-project
  workflow_set: from-project
  supplied: from-project
`
    );
    await writePackWorkflow(
      'alpha',
      'layered',
      `
name: layered
description: reads five settings
inputs:
  workflow_set:
    default: from-workflow
  workflow_only:
    default: from-workflow
  supplied:
    default: from-workflow
nodes:
  - id: emit
    bash: echo "a=$INPUTS_ONLY_PACK b=$INPUTS_PROJECT_SET c=$INPUTS_WORKFLOW_SET d=$INPUTS_SUPPLIED e=$INPUTS_WORKFLOW_ONLY"
`
    );

    const store = new InMemoryStore();
    const result = await executeWorkflow(
      makeDeps(store),
      makePlatform(),
      'conv-plat',
      cwd,
      await discover('layered'),
      'goal',
      { conversationId: 'conv-db' },
      { baseBranch: 'main', inputs: { supplied: 'from-input' } }
    );

    expect(result.success).toBe(true);
    const run = runNamed(store, 'layered');
    expect(nodeOutput(store, run?.id, 'emit')).toContain(
      'a=from-pack b=from-project c=from-project d=from-input e=from-workflow'
    );
    // Resolved once at run start and fixed on the row.
    expect(run?.metadata?.inputs).toEqual({
      only_pack: 'from-pack',
      project_set: 'from-project',
      workflow_set: 'from-project',
      supplied: 'from-input',
      workflow_only: 'from-workflow',
    });
    expect(dispatchOf(run)?.pack).toBe('alpha');
    // Only what the run was invoked with, so a re-run leaves the rest to their defaults.
    expect(readSuppliedRunInputs(run?.metadata)).toEqual({ supplied: 'from-input' });
  });

  it('a flat workflow has no pack and gets no settings', async () => {
    await writeFile(
      join(cwd, '.archon', 'workflows', 'flat.yaml'),
      'name: flat\ndescription: flat\nnodes:\n  - id: emit\n    bash: echo flat\n'
    );
    const store = new InMemoryStore();
    const result = await executeWorkflow(
      makeDeps(store),
      makePlatform(),
      'conv-plat',
      cwd,
      await discover('flat'),
      'goal',
      { conversationId: 'conv-db' },
      { baseBranch: 'main' }
    );
    expect(result.success).toBe(true);
    expect(dispatchOf(runNamed(store, 'flat'))?.pack).toBeUndefined();
  });

  it('refuses to start when the project settings file holds a bad value, naming the file and key', async () => {
    await writePackDeclaration(
      'alpha',
      'inputs:\n  strict_mode:\n    type: bool\n    default: false\n'
    );
    await writeProjectSettings('alpha', 'settings:\n  strict_mode: maybe\n');
    await writePackWorkflow(
      'alpha',
      'bad-value',
      'name: bad-value\ndescription: d\nnodes:\n  - id: emit\n    bash: echo "$INPUTS_STRICT_MODE"\n'
    );

    const store = new InMemoryStore();
    const outcome = executeWorkflow(
      makeDeps(store),
      makePlatform(),
      'conv-plat',
      cwd,
      await discover('bad-value'),
      'goal',
      { conversationId: 'conv-db' },
      { baseBranch: 'main' }
    );
    await expect(outcome).rejects.toThrow(join('.archon', 'packs', 'alpha.yaml'));
    await expect(outcome).rejects.toThrow('strict_mode');
    expect(runNamed(store, 'bad-value')).toBeUndefined();
  });

  it('fails a pending row handed over for the run when the project settings refuse it', async () => {
    await writePackDeclaration('alpha', 'inputs:\n  strict_mode:\n    type: bool\n');
    await writeProjectSettings('alpha', 'settings:\n  strict_mode: maybe\n');
    await writePackWorkflow(
      'alpha',
      'pending-bad',
      'name: pending-bad\ndescription: d\nnodes:\n  - id: emit\n    bash: echo hi\n'
    );
    const store = new InMemoryStore();
    const pending = await store.createWorkflowRun({
      workflow_name: 'pending-bad',
      user_message: 'goal',
      working_path: cwd,
    });

    await expect(
      executeWorkflow(
        makeDeps(store),
        makePlatform(),
        'conv-plat',
        cwd,
        await discover('pending-bad'),
        'goal',
        { conversationId: 'conv-db' },
        { baseBranch: 'main', preCreatedRun: pending }
      )
    ).rejects.toThrow('strict_mode');
    const row = await store.getWorkflowRun(pending.id);
    expect(row?.status).toBe('failed');
    expect(String(row?.metadata?.error)).toContain(join('.archon', 'packs', 'alpha.yaml'));
  });

  it('keeps the settings and in-pack name a run started with across a resume, even after the project file changes', async () => {
    await writePackDeclaration('alpha', 'inputs:\n  tone:\n    default: plain\n');
    await writeProjectSettings('alpha', 'settings:\n  tone: before\n');
    await writePackWorkflow(
      'alpha',
      'gated',
      `
name: gated
description: reads a setting after a gate
nodes:
  - id: gate
    wait:
      attention: hold
      form: approval
  - id: after-gate
    prompt: "tone is $INPUTS.tone"
    depends_on: [gate]
`
    );

    // Published under another name than its `name:`, as an installed entrypoint alias is.
    const gated = await discover('gated');
    const published = resolveWorkflow({
      ...gated,
      name: 'acme/alpha:hold',
      nodes: [...gated.nodes],
    });
    const store = new InMemoryStore();
    const { deps, prompts } = recordingDeps(store);
    await executeWorkflow(
      deps,
      makePlatform(),
      'conv-plat',
      cwd,
      published,
      'goal',
      { conversationId: 'conv-db' },
      { baseBranch: 'main' }
    );
    const run = runNamed(store, 'acme/alpha:hold');
    expect(run?.status).toBe('paused');
    expect(dispatchOf(run)).toMatchObject({ pack: 'alpha', pack_workflow: 'gated' });

    await writeProjectSettings('alpha', 'settings:\n  tone: after\n');
    store.answerWait(run!.id);
    const hydrated = await hydrateResumableRun(deps, (await store.getWorkflowRun(run!.id))!);
    expect(hydrated).not.toBeNull();
    await executeWorkflow(
      deps,
      makePlatform(),
      'conv-plat',
      cwd,
      published,
      run!.user_message,
      { conversationId: 'conv-db' },
      { ...hydrated! }
    );

    const resumed = await store.getWorkflowRun(run!.id);
    expect(resumed?.status).toBe('completed');
    expect(prompts.some(p => p.includes('tone is before'))).toBe(true);
    expect(prompts.some(p => p.includes('tone is after'))).toBe(false);
    expect(dispatchOf(resumed ?? undefined)).toMatchObject({
      pack: 'alpha',
      pack_workflow: 'gated',
    });
  });
});

describe('a pack run from its own folder', () => {
  /** `cwd` as the pack's checkout; with `owner` it is published as `<owner>/kit`. */
  async function writeFolderPack(owner: string | null = 'acme'): Promise<void> {
    await writeFile(
      join(cwd, 'archon-plugin.json'),
      JSON.stringify({
        schemaVersion: 1,
        kind: 'workflow-pack',
        name: 'kit',
        ...(owner !== null ? { owner } : {}),
        description: 'fixture pack',
        entrypoints: { gated: 'gated/gated.yaml' },
      })
    );
    await mkdir(join(cwd, '.pack'), { recursive: true });
    await writeFile(join(cwd, '.pack', 'pack.yaml'), 'inputs:\n  tone:\n    default: plain\n');
    await mkdir(join(cwd, 'gated'), { recursive: true });
    await writeFile(
      join(cwd, 'gated', 'gated.yaml'),
      `
name: gated
description: reads a setting after a gate
nodes:
  - id: gate
    wait:
      attention: hold
      form: approval
  - id: after-gate
    prompt: "tone is $INPUTS.tone"
    depends_on: [gate]
`
    );
  }

  const notices = (store: InMemoryStore, runId: string | undefined) =>
    store.events.filter(e => e.workflow_run_id === runId && e.event_type === 'workflow_notice');

  async function start(
    store: InMemoryStore,
    deps: WorkflowDeps,
    platform = makePlatform()
  ): Promise<WorkflowRun> {
    const before = new Set(store.runs.keys());
    await executeWorkflow(
      deps,
      platform,
      'conv-plat',
      cwd,
      await discover('gated'),
      'goal',
      { conversationId: 'conv-db' },
      { baseBranch: 'main' }
    );
    const run = [...store.runs.values()].find(r => !before.has(r.id));
    if (!run) throw new Error('no run started');
    return run;
  }

  it("reads the installed pack's settings file when its manifest declares an owner", async () => {
    await writeFolderPack();
    await writeProjectSettings('acme.kit', 'settings:\n  tone: from-project\n');
    const store = new InMemoryStore();
    const run = await start(store, recordingDeps(store).deps);
    expect(run.metadata?.inputs).toEqual({ tone: 'from-project' });
    // The discovery key is unchanged: only the settings file follows the published identity.
    expect(dispatchOf(run)).toMatchObject({ pack: 'kit', pack_workflow: 'gated' });
    expect(notices(store, run.id)).toEqual([]);
  });

  it.each([
    ['declares an owner', 'acme', 'kit', 'acme.kit'],
    ['declares none', null, 'acme.kit', 'kit'],
  ])(
    'names both files when its manifest %s and the settings sit under another key: in the startup message and a notice, once, not on resume',
    async (_case, owner, written, expected) => {
      await writeFolderPack(owner);
      await writeProjectSettings(written, 'settings:\n  tone: from-project\n');
      const store = new InMemoryStore();
      const { deps } = recordingDeps(store);
      const platform = makePlatform();
      const run = await start(store, deps, platform);
      expect(run.metadata?.inputs).toEqual({ tone: 'plain' });
      const read = `.archon/packs/${expected}.yaml`;
      const found = `.archon/packs/${written}.yaml`;
      const sent = (platform.sendMessage as ReturnType<typeof mock>).mock.calls.map(call =>
        String(call[1])
      );
      expect(
        sent.filter(text => text.includes(`${read} does not exist`) && text.includes(found))
      ).toHaveLength(1);
      expect(notices(store, run.id).map(e => e.data)).toEqual([
        {
          text: expect.stringContaining(`${read} does not exist`),
          node: null,
          labels: { kind: 'pack_settings_misnamed', read, found },
        },
      ]);
      expect(String(notices(store, run.id)[0]?.data?.text)).toContain(`${found} is not read`);

      store.answerWait(run.id);
      const hydrated = await hydrateResumableRun(deps, (await store.getWorkflowRun(run.id))!);
      await executeWorkflow(
        deps,
        makePlatform(),
        'conv-plat',
        cwd,
        await discover('gated'),
        run.user_message,
        { conversationId: 'conv-db' },
        { ...hydrated! }
      );
      expect((await store.getWorkflowRun(run.id))?.status).toBe('completed');
      expect(notices(store, run.id)).toHaveLength(1);
    }
  );

  it("gives a deprecated pack's message in the startup message and a notice, once, not on resume", async () => {
    await writeFolderPack();
    const message = 'This pack is deprecated; use acme/kit2 instead.';
    await writeFile(
      join(cwd, '.pack', 'pack.yaml'),
      `deprecated: ${message}\ninputs:\n  tone:\n    default: plain\n`
    );
    const store = new InMemoryStore();
    const { deps } = recordingDeps(store);
    const platform = makePlatform();
    const run = await start(store, deps, platform);
    const sent = (platform.sendMessage as ReturnType<typeof mock>).mock.calls.map(call =>
      String(call[1])
    );
    expect(sent.filter(text => text.includes(message))).toHaveLength(1);
    expect(notices(store, run.id).map(e => e.data)).toEqual([
      { text: message, node: null, labels: { kind: 'pack_deprecated', pack: 'kit' } },
    ]);

    store.answerWait(run.id);
    const hydrated = await hydrateResumableRun(deps, (await store.getWorkflowRun(run.id))!);
    const resumePlatform = makePlatform();
    await executeWorkflow(
      deps,
      resumePlatform,
      'conv-plat',
      cwd,
      await discover('gated'),
      run.user_message,
      { conversationId: 'conv-db' },
      { ...hydrated! }
    );
    expect((await store.getWorkflowRun(run.id))?.status).toBe('completed');
    expect(notices(store, run.id)).toHaveLength(1);
    const resent = (resumePlatform.sendMessage as ReturnType<typeof mock>).mock.calls;
    expect(resent.filter(call => String(call[1]).includes(message))).toEqual([]);
  });
});

describe('composition: a run reads its own pack, a child run its own', () => {
  beforeEach(async () => {
    await writePackDeclaration('alpha', 'inputs:\n  tone:\n    default: alpha-default\n');
    await writePackDeclaration('beta', 'inputs:\n  tone:\n    default: beta-default\n');
    await writeProjectSettings('alpha', 'settings:\n  tone: alpha-project\n');
    await writeProjectSettings('beta', 'settings:\n  tone: beta-project\n');
  });

  it('a block included from another pack reads only what its includer passes', async () => {
    await writePackWorkflow(
      'beta',
      'beta-block',
      `
name: beta-block
description: reads tone, which its own pack also declares as a setting
nodes:
  - id: speak
    prompt: "beta says $INPUTS.tone"
  - id: shell
    bash: echo "beta-env=$INPUTS_TONE"
    depends_on: [speak]
`
    );
    await writePackWorkflow(
      'alpha',
      'alpha-host',
      `
name: alpha-host
description: passes a literal tone to a block from another pack
nodes:
  - id: blk
    include: beta-block
    with:
      tone: passed
`
    );
    await writePackWorkflow(
      'alpha',
      'alpha-silent',
      'name: alpha-silent\ndescription: passes nothing\nnodes:\n  - id: blk\n    include: beta-block\n'
    );

    // An includer that passes nothing does not load: the block's pack supplies no value.
    const { workflows, errors } = await discoverWorkflows(cwd, {
      loadDefaults: false,
    });
    expect(workflows.map(w => w.workflow.name)).not.toContain('alpha-silent');
    expect(errors.find(e => e.filename === 'alpha-silent.yaml')?.error).toContain(
      'references missing input $INPUTS.tone'
    );

    const store = new InMemoryStore();
    const { deps, prompts } = recordingDeps(store);
    const result = await executeWorkflow(
      deps,
      makePlatform(),
      'conv-plat',
      cwd,
      await discover('alpha-host'),
      'goal',
      { conversationId: 'conv-db' },
      { baseBranch: 'main' }
    );

    expect(result.success).toBe(true);
    // The block reads what with: passed: not its own pack's value, nor the run's setting.
    expect(prompts.some(p => p.includes('beta says passed'))).toBe(true);
    const run = runNamed(store, 'alpha-host');
    expect(nodeOutput(store, run?.id, 'blk__shell')).toContain('beta-env=passed');
    // The run itself reads its own pack's setting.
    expect(run?.metadata?.inputs).toMatchObject({ tone: 'alpha-project' });
    expect(dispatchOf(run)).toMatchObject({ pack: 'alpha', inputs_resolved: true });
  });

  it('a block included from its own pack reads the run setting, as it does run directly', async () => {
    const block = `
name: beta-block
description: reads its pack's tone and declares nothing
nodes:
  - id: speak
    prompt: "beta says $INPUTS.tone"
  - id: shell
    bash: echo "beta-env=$INPUTS_TONE"
    depends_on: [speak]
`;
    await writePackWorkflow('beta', 'beta-block', block);
    await writePackWorkflow(
      'beta',
      'beta-item',
      `
name: beta-item
description: a fan-out body that declares only its item
inputs:
  item: {}
nodes:
  - id: shell
    bash: echo "item-env=$INPUTS_ITEM-$INPUTS_TONE"
  - id: gated
    bash: echo "item-gated"
    when: "$INPUTS.tone == 'beta-project'"
`
    );
    await writePackWorkflow(
      'beta',
      'beta-host',
      `
name: beta-host
description: includes two blocks of its own pack and passes nothing
nodes:
  - id: blk
    include: beta-block
  - id: fan
    include: beta-item
    fan_out:
      items: '["a"]'
      as: item
`
    );

    for (const name of ['beta-host', 'beta-block']) {
      const store = new InMemoryStore();
      const { deps, prompts } = recordingDeps(store);
      const result = await executeWorkflow(
        deps,
        makePlatform(),
        'conv-plat',
        cwd,
        await discover(name),
        'goal',
        { conversationId: 'conv-db' },
        { baseBranch: 'main' }
      );
      expect(result.success).toBe(true);
      expect(prompts.some(p => p.includes('beta says beta-project'))).toBe(true);
      const runId = runNamed(store, name)?.id;
      const shell = name === 'beta-host' ? 'blk__shell' : 'shell';
      expect(nodeOutput(store, runId, shell)).toContain('beta-env=beta-project');
      if (name === 'beta-host') {
        const outputs = store.events
          .filter(e => e.workflow_run_id === runId && e.event_type === 'node_completed')
          .map(e => String(e.data?.node_output));
        expect(outputs.some(o => o.includes('item-env=a-beta-project'))).toBe(true);
        expect(outputs.some(o => o.includes('item-gated'))).toBe(true);
      }
    }
  });

  it('an optional setting with no value stays unset in a same-pack block, as run directly', async () => {
    await writePackDeclaration('gamma', 'inputs:\n  mood: {}\n');
    await writePackWorkflow(
      'gamma',
      'gamma-block',
      'name: gamma-block\ndescription: raw read\nnodes:\n  - id: shell\n    bash: echo "mood=[$INPUTS_MOOD]"\n'
    );
    await writePackWorkflow(
      'gamma',
      'gamma-item',
      'name: gamma-item\ndescription: body\ninputs:\n  item: {}\nnodes:\n  - id: shell\n    bash: echo "item-mood=[$INPUTS_MOOD]"\n'
    );
    await writePackWorkflow(
      'gamma',
      'gamma-host',
      `
name: gamma-host
description: includes and fans out blocks of its own pack
nodes:
  - id: blk
    include: gamma-block
  - id: fan
    include: gamma-item
    fan_out:
      items: '["a"]'
      as: item
`
    );

    for (const name of ['gamma-host', 'gamma-block']) {
      const store = new InMemoryStore();
      const result = await executeWorkflow(
        makeDeps(store),
        makePlatform(),
        'conv-plat',
        cwd,
        await discover(name),
        'goal',
        { conversationId: 'conv-db' },
        { baseBranch: 'main' }
      );
      expect(result.success).toBe(true);
      const runId = runNamed(store, name)?.id;
      const outputs = store.events
        .filter(e => e.workflow_run_id === runId && e.event_type === 'node_completed')
        .map(e => String(e.data?.node_output));
      expect(outputs.some(o => o.startsWith('mood=[]'))).toBe(true);
      if (name === 'gamma-host') expect(outputs.some(o => o.includes('item-mood=[]'))).toBe(true);
    }
  });

  it('an explicit with: of an input the run lacks still fails the block', async () => {
    const reads = (name: string, inputs: string): string =>
      `name: ${name}\ndescription: reads x\n${inputs}nodes:\n  - id: shell\n    bash: echo "x=[$INPUTS_X]"\n`;
    await writePackWorkflow('beta', 'beta-x', reads('beta-x', ''));
    await writePackWorkflow(
      'beta',
      'beta-x-default',
      reads('beta-x-default', 'inputs:\n  x:\n    default: fallback\n')
    );
    await writePackWorkflow(
      'beta',
      'beta-x-item',
      reads('beta-x-item', 'inputs:\n  item: {}\n  x:\n    default: fallback\n')
    );
    const hosts: Record<string, string> = {
      'alpha-x': '  - id: blk\n    include: beta-x\n    with:\n      x: $INPUTS.x\n',
      'alpha-x-default':
        '  - id: blk\n    include: beta-x-default\n    with:\n      x: $INPUTS.x\n',
      'alpha-x-fan':
        '  - id: fan\n    include: beta-x-item\n    with:\n      x: $INPUTS.x\n    fan_out:\n      items: \'["a"]\'\n      as: item\n',
    };
    for (const [name, nodes] of Object.entries(hosts)) {
      await writePackWorkflow(
        'alpha',
        name,
        `name: ${name}\ndescription: passes x\nnodes:\n${nodes}`
      );
    }

    for (const name of Object.keys(hosts)) {
      const store = new InMemoryStore();
      const result = await executeWorkflow(
        makeDeps(store),
        makePlatform(),
        'conv-plat',
        cwd,
        await discover(name),
        'goal',
        { conversationId: 'conv-db' },
        { baseBranch: 'main' }
      );
      expect(result.success).toBe(false);
      const failed = store.events.find(e => e.event_type === 'node_failed');
      expect(String(failed?.data?.error)).toContain("Unknown input '$INPUTS.x'");
    }
  });

  describe('a value for a setting that only the run knows', () => {
    beforeEach(async () => {
      await writePackDeclaration(
        'kit',
        'inputs:\n  tracker: { type: enum, values: [github, linear], default: github }\n  version: { default: "0" }\n'
      );
      await writePackWorkflow('kit', 'kit-block', kitBlock('{}'));
    });

    const kitBlock = (tracker: string) =>
      `name: kit-block\ndescription: d\ninputs:\n  tracker: ${tracker}\n  version: { default: "0" }\nnodes:\n  - id: say\n    prompt: "t=$INPUTS.tracker v=$INPUTS.version"\n`;

    async function run(use: string): Promise<{
      success: boolean;
      prompts: string[];
      errors: string[];
      store: InMemoryStore;
    }> {
      await writeFile(
        join(cwd, '.archon', 'workflows', 'host.yaml'),
        `name: host\ndescription: d\nnodes:\n${use}`
      );
      const store = new InMemoryStore();
      const { deps, prompts } = recordingDeps(store);
      const { success } = await executeWorkflow(
        deps,
        makePlatform(),
        'conv-plat',
        cwd,
        await discover('host'),
        'goal',
        { conversationId: 'conv-db' },
        { baseBranch: 'main' }
      );
      const errors = store.events
        .filter(e => e.event_type === 'node_failed')
        .map(e => String(e.data?.error));
      return { success, prompts, errors, store };
    }

    const uses: [string, (value: string) => string][] = [
      [
        'an include',
        value =>
          `  - id: p\n    bash: printf ${value}\n  - id: blk\n    include: kit-block\n    depends_on: [p]\n    with: { tracker: $p.output }\n`,
      ],
      [
        'a fan-out include, as its item',
        value =>
          `  - id: blk\n    include: kit-block\n    fan_out: { items: '["github", "${value}"]', as: tracker }\n`,
      ],
      [
        'a workflow: node',
        value =>
          `  - id: p\n    bash: printf ${value}\n  - id: blk\n    workflow: kit-block\n    depends_on: [p]\n    with: { tracker: $p.output }\n`,
      ],
    ];

    it.each(uses)('%s refuses a wrong one before the block spends', async (_case, use) => {
      const { success, prompts, errors, store } = await run(use('jira'));
      expect(success).toBe(false);
      expect(errors.some(e => e.includes("input 'tracker' must be one of github, linear"))).toBe(
        true
      );
      expect(prompts).toEqual([]);
      expect(runNamed(store, 'kit-block')).toBeUndefined();
    });

    it('a number on a workflow: node is refused before the child starts', async () => {
      const { success, prompts, store } = await run(
        '  - id: blk\n    workflow: kit-block\n    with: { version: 1.10, tracker: github }\n'
      );
      expect(success).toBe(false);
      expect(prompts).toEqual([]);
      expect(runNamed(store, 'kit-block')).toBeUndefined();
    });

    describe('in a run that continues', () => {
      /** Run `host` of the pack up to a failing first step, then resume it past that step. */
      async function resume(
        nodes: string,
        acceptedBeforeTheRule: boolean
      ): Promise<{ status: string | undefined; prompts: string[] }> {
        const flag = join(cwd, 'flag');
        await writePackWorkflow(
          'kit',
          'host',
          `name: host\ndescription: d\ninputs:\n  tracker: { default: ${acceptedBeforeTheRule ? 'jira' : 'github'} }\nnodes:\n  - id: gate\n    bash: test -f '${flag}' && printf jira\n${nodes}`
        );
        const load = async (): Promise<ResolvedWorkflow> => {
          const found = await discoverWorkflows(cwd, { loadDefaults: false, admittedRun: true });
          return found.workflows.find(w => w.workflow.name === 'host')!.workflow;
        };
        const store = new InMemoryStore();
        const { deps, prompts } = recordingDeps(store);
        const execute = async (options: Parameters<typeof executeWorkflow>[7]): Promise<unknown> =>
          executeWorkflow(
            deps,
            makePlatform(),
            'conv-plat',
            cwd,
            await load(),
            'goal',
            { conversationId: 'conv-db' },
            options
          );
        await execute({ baseBranch: 'main' });
        const run = runNamed(store, 'host')!;
        expect(run.status).toBe('failed');
        // A row from before the rule has no such mark.
        if (acceptedBeforeTheRule) delete run.metadata.settings_checked;
        await writeFile(flag, '');
        await execute({ ...(await hydrateResumableRun(deps, run))! });
        return { status: (await store.getWorkflowRun(run.id))?.status, prompts };
      }

      const calls: [string, string][] = [
        ['an include', 'include: kit-block'],
        ['a fan-out include', `include: kit-block\n    fan_out: { items: '["x"]', as: item }`],
        ['a workflow: node', 'workflow: kit-block'],
      ];
      const call = (target: string, tracker: string) =>
        `  - id: blk\n    ${target}\n    depends_on: [gate]\n    with: { version: 1.10, tracker: ${tracker} }\n`;

      it.each(calls)(
        '%s keeps the wrong default and number of a run accepted before the rule',
        async (_case, target) => {
          // The block's own default is as wrong as the one the run passes.
          const block = kitBlock('{ default: jira }');
          await writePackWorkflow(
            'kit',
            'kit-block',
            target.includes('fan_out') ? block.replace('inputs:\n', 'inputs:\n  item: {}\n') : block
          );
          const { status, prompts } = await resume(call(target, '$INPUTS.tracker'), true);
          expect(status).toBe('completed');
          expect(prompts.some(p => p.includes('t=jira v=1.1'))).toBe(true);
        }
      );

      it('still refuses a wrong value that a run accepted under the rule computes', async () => {
        const nodes = call('include: kit-block', '$gate.output').replace('1.10', '"1.10"');
        const { status, prompts } = await resume(nodes, false);
        expect(status).toBe('failed');
        expect(prompts).toEqual([]);
      });
    });

    it.each(uses)('%s takes a right one', async (_case, use) => {
      const { success, prompts } = await run(use('linear'));
      expect(success).toBe(true);
      expect(prompts.some(p => p.includes('t=linear'))).toBe(true);
    });
  });

  it("refuses an included block's raw $INPUTS_<setting> read its includer does not pass", async () => {
    await writePackWorkflow(
      'beta',
      'beta-raw',
      'name: beta-raw\ndescription: raw read\nnodes:\n  - id: shell\n    bash: echo "beta-env=$INPUTS_TONE"\n'
    );
    await writePackWorkflow(
      'beta',
      'beta-script',
      'name: beta-script\ndescription: named script read\nnodes:\n  - id: speak\n    script: speak\n    runtime: bun\n'
    );
    await mkdir(join(cwd, '.archon', 'workflows', 'beta', 'beta-script', 'scripts'), {
      recursive: true,
    });
    await writeFile(
      join(cwd, '.archon', 'workflows', 'beta', 'beta-script', 'scripts', 'speak.ts'),
      'console.log(`beta-env=${process.env.INPUTS_TONE}`);\n'
    );
    for (const block of ['beta-raw', 'beta-script']) {
      await writePackWorkflow(
        'alpha',
        `alpha-${block}`,
        `name: alpha-${block}\ndescription: passes nothing\nnodes:\n  - id: blk\n    include: ${block}\n`
      );
    }

    const { workflows, errors } = await discoverWorkflows(cwd, {
      loadDefaults: false,
    });
    const loaded = workflows.map(w => w.workflow.name);
    expect(loaded).not.toContain('alpha-beta-raw');
    expect(loaded).not.toContain('alpha-beta-script');
    const rawError = errors.find(e => e.filename === 'alpha-beta-raw.yaml')?.error;
    expect(rawError).toContain("Node 'blk'");
    expect(rawError).toContain("included node 'shell'");
    expect(rawError).toContain("'INPUTS_TONE'");
    const scriptError = errors.find(e => e.filename === 'alpha-beta-script.yaml')?.error;
    expect(scriptError).toContain("included node 'speak'");
    expect(scriptError).toContain("'INPUTS_TONE'");
    // The blocks themselves still load: run directly, a workflow reads its pack raw.
    expect(loaded).toContain('beta-raw');
    expect(loaded).toContain('beta-script');
  });

  it('a workflow run directly reads its own pack setting raw', async () => {
    await writePackWorkflow(
      'beta',
      'beta-raw',
      'name: beta-raw\ndescription: raw read\nnodes:\n  - id: shell\n    bash: echo "beta-env=$INPUTS_TONE"\n'
    );

    const store = new InMemoryStore();
    const result = await executeWorkflow(
      makeDeps(store),
      makePlatform(),
      'conv-plat',
      cwd,
      await discover('beta-raw'),
      'goal',
      { conversationId: 'conv-db' },
      { baseBranch: 'main' }
    );

    expect(result.success).toBe(true);
    expect(nodeOutput(store, runNamed(store, 'beta-raw')?.id, 'shell')).toContain(
      'beta-env=beta-project'
    );
  });

  it("refuses a workflow: with: that sets the child's pack setting, typed or not", async () => {
    await writePackWorkflow(
      'beta',
      'beta-child',
      'name: beta-child\ndescription: child\nnodes:\n  - id: emit\n    bash: echo "child-tone=$INPUTS_TONE"\n'
    );
    await writePackWorkflow(
      'alpha',
      'alpha-parent',
      'name: alpha-parent\ndescription: parent\nnodes:\n  - id: sub\n    workflow: beta-child\n    with:\n      tone: true\n'
    );

    const store = new InMemoryStore();
    const result = await executeWorkflow(
      makeDeps(store),
      makePlatform(),
      'conv-plat',
      cwd,
      await discover('alpha-parent'),
      'goal',
      { conversationId: 'conv-db' },
      { baseBranch: 'main' }
    );

    expect(result.success).toBe(false);
    expect(runNamed(store, 'beta-child')).toBeUndefined();
    const failed = store.events.find(e => e.event_type === 'node_failed' && e.step_name === 'sub');
    expect(String(failed?.data?.error)).toContain("which 'with:' cannot set");
  });

  it('a workflow: child from another pack keeps its own pack and source', async () => {
    await writePackWorkflow(
      'beta',
      'beta-child',
      'name: beta-child\ndescription: child\nnodes:\n  - id: emit\n    bash: echo "child-tone=$INPUTS_TONE"\n'
    );
    await writePackWorkflow(
      'alpha',
      'alpha-parent',
      'name: alpha-parent\ndescription: parent\nnodes:\n  - id: sub\n    workflow: beta-child\n'
    );

    const store = new InMemoryStore();
    const result = await executeWorkflow(
      makeDeps(store),
      makePlatform(),
      'conv-plat',
      cwd,
      await discover('alpha-parent'),
      'goal',
      { conversationId: 'conv-db' },
      { baseBranch: 'main', source: 'project' }
    );

    expect(result.success).toBe(true);
    const child = runNamed(store, 'beta-child');
    expect(dispatchOf(child)).toMatchObject({
      pack: 'beta',
      pack_workflow: 'beta-child',
      source: 'project',
    });
    expect(nodeOutput(store, child?.id, 'emit')).toContain('child-tone=beta-project');
    expect(dispatchOf(runNamed(store, 'alpha-parent'))?.pack).toBe('alpha');
  });

  it("a workflow: child of a deprecated pack gives no notice; the top-level run gives its own pack's", async () => {
    await writePackDeclaration('alpha', 'deprecated: alpha is going away.\n');
    await writePackDeclaration('beta', 'deprecated: beta is going away.\n');
    await writePackWorkflow(
      'beta',
      'beta-child',
      'name: beta-child\ndescription: child\nnodes:\n  - id: emit\n    bash: echo hi\n'
    );
    await writePackWorkflow(
      'alpha',
      'alpha-parent',
      'name: alpha-parent\ndescription: parent\nnodes:\n  - id: sub\n    workflow: beta-child\n'
    );
    await writeProjectSettings('alpha', '');
    await writeProjectSettings('beta', '');

    const store = new InMemoryStore();
    const platform = makePlatform();
    const result = await executeWorkflow(
      makeDeps(store),
      platform,
      'conv-plat',
      cwd,
      await discover('alpha-parent'),
      'goal',
      { conversationId: 'conv-db' },
      { baseBranch: 'main', source: 'project' }
    );

    expect(result.success).toBe(true);
    const notices = store.events
      .filter(e => e.event_type === 'workflow_notice')
      .map(e => [e.workflow_run_id, e.data?.text]);
    expect(notices).toEqual([[runNamed(store, 'alpha-parent')?.id, 'alpha is going away.']]);
    const sent = (platform.sendMessage as ReturnType<typeof mock>).mock.calls.map(call =>
      String(call[1])
    );
    expect(sent.filter(text => text.includes('beta is going away.'))).toEqual([]);
  });

  it('a workflow: child whose pack declaration is invalid fails naming the declaration', async () => {
    await writePackDeclaration('gamma', 'inputs:\n  strict:\n    type: bool\n    default: maybe\n');
    await writePackWorkflow(
      'gamma',
      'gamma-child',
      'name: gamma-child\ndescription: child\nnodes:\n  - id: emit\n    bash: echo hi\n'
    );
    await writePackWorkflow(
      'alpha',
      'alpha-parent',
      'name: alpha-parent\ndescription: parent\nnodes:\n  - id: sub\n    workflow: gamma-child\n'
    );

    const store = new InMemoryStore();
    const result = await executeWorkflow(
      makeDeps(store),
      makePlatform(),
      'conv-plat',
      cwd,
      await discover('alpha-parent'),
      'goal',
      { conversationId: 'conv-db' },
      { baseBranch: 'main' }
    );

    expect(result.success).toBe(false);
    const failed = store.events.find(e => e.event_type === 'node_failed' && e.step_name === 'sub');
    expect(String(failed?.data?.error)).toContain("Sub-run workflow 'gamma-child' failed to load");
    expect(String(failed?.data?.error)).toContain('.pack/pack.yaml');
  });
});
