import { describe, expect, test } from 'bun:test';
import { mkdir, mkdtemp, rm, writeFile } from 'fs/promises';
import { tmpdir } from 'os';
import { join } from 'path';
import { OpenAPIHono } from '@hono/zod-openapi';
import { workflowOfRun } from '@archon/core/workflows/rebuild-reads';
import { trackTempRoots } from '@archon/paths/test-utils';
import { providerRegistry } from '@archon/providers';
import type { WorkflowRun } from '@archon/workflows/schemas/workflow-run';
import { captureWorkflowSource } from '@archon/workflows/workflow-source';
import { registerRunGraphRoute } from './api.run-graph';
import { workflowRunGraphResponseSchema } from './schemas/workflow.schemas';

const track = trackTempRoots();

/** `build` with a step, a loop group whose body has one node, and a last step. */
const EXECUTED = `name: build
description: d
nodes:
  - id: prep
    bash: "true"
  - id: rounds
    depends_on: [prep]
    loop_group:
      until_bash: "true"
      max_iterations: 2
      nodes:
        - id: inner
          prompt: Work
  - id: done
    depends_on: [rounds]
    bash: "true"
`;
const OTHER = 'name: build\ndescription: d\nnodes:\n  - id: unrelated\n    bash: "true"\n';

const EXECUTED_NODES: Awaited<ReturnType<typeof nodesOf>> = [
  { id: 'prep', kind: 'bash', dependsOn: [], loopGroup: null },
  { id: 'rounds', kind: 'loop_group', dependsOn: ['prep'], loopGroup: null },
  { id: 'rounds.inner', kind: 'prompt', dependsOn: [], loopGroup: 'rounds' },
  { id: 'done', kind: 'bash', dependsOn: ['rounds'], loopGroup: null },
];

async function writeBuild(root: string, body: string): Promise<void> {
  const folder = join(root, '.archon', 'workflows');
  await mkdir(folder, { recursive: true });
  await writeFile(join(folder, 'build.yaml'), body);
}

/** A registered project, a separate directory of workflows, and a run whose source is `from`. */
async function runOf(from: 'project' | 'external') {
  const root = track(await mkdtemp(join(tmpdir(), 'archon-run-graph-route-')));
  const dirs = { project: join(root, 'project'), external: join(root, 'external') };
  await mkdir(dirs.project);
  await writeBuild(dirs[from], EXECUTED);
  const capture = await captureWorkflowSource({
    sourceRoot: dirs[from],
    captureRoot: join(root, 'capture'),
  });
  const { captured_at, digest, source_config, file_count, byte_count } = capture.manifest;
  const run: WorkflowRun = {
    origin: { conversationId: 'conversation-1' },
    id: 'run-1',
    workflow_name: 'build',
    conversation_id: 'conversation-1',
    parent_conversation_id: null,
    codebase_id: 'cb-1',
    status: 'running',
    outcome: null,
    completed_outcome: null,
    user_message: '',
    metadata: {
      workflow_source: {
        version: 1,
        root: capture.anchor.root,
        origin: capture.origin,
        captured_at,
        digest,
        source_config,
        file_count,
        byte_count,
      },
    },
    active_phase_started_at: null,
    started_at: new Date(),
    completed_at: null,
    last_activity_at: null,
    working_path: null,
    user_id: null,
    parent_run_id: null,
    adopted_from_run_id: null,
    output_root: null,
    checkout_baseline: null,
    files_retired_at: null,
    item_id: null,
  };
  const codebase = {
    id: 'cb-1',
    name: 'project',
    kind: 'folder' as const,
    repository_url: null,
    default_cwd: dirs.project,
    default_branch: null,
    ai_assistant_type: 'claude',
    storage_key: null,
    commands: {},
    created_at: new Date(),
    updated_at: new Date(),
  };
  const host = {
    deps: {
      providers: providerRegistry,
      loadConfig: async () => ({
        assistant: 'claude',
        assistants: { claude: {}, codex: {} },
        commands: {},
      }),
    },
    records: {
      codebases: { getCodebase: async (id: string) => (id === codebase.id ? codebase : null) },
    },
  };
  const read = (status: WorkflowRun['status'] = 'running') => {
    const app = new OpenAPIHono();
    registerRunGraphRoute(app, {
      getRun: async id => (id === run.id ? { ...run, status } : null),
      workflowOfRun: asked => workflowOfRun(host, asked),
    });
    return app.request('/api/workflows/runs/run-1/graph');
  };
  return { ...dirs, capture: capture.anchor.root, read };
}

async function nodesOf(response: Response) {
  expect(response.status).toBe(200);
  const { nodes } = workflowRunGraphResponseSchema.parse(await response.json());
  return nodes.map(({ id, kind, dependsOn, loopGroup }) => ({ id, kind, dependsOn, loopGroup }));
}

describe('GET /api/workflows/runs/{runId}/graph', () => {
  test('a run from an external source keeps its graph when that source and the project change', async () => {
    const run = await runOf('external');
    expect(await nodesOf(await run.read())).toEqual(EXECUTED_NODES);

    await writeBuild(run.external, OTHER);
    await writeBuild(run.project, OTHER);
    expect(await nodesOf(await run.read('running'))).toEqual(EXECUTED_NODES);
    expect(await nodesOf(await run.read('completed'))).toEqual(EXECUTED_NODES);
  });

  test("a run of the project's own workflow is served its graph", async () => {
    expect(await nodesOf(await (await runOf('project')).read())).toEqual(EXECUTED_NODES);
  });

  test('a recorded source that is gone is refused, not replaced by the live workflow', async () => {
    const run = await runOf('project');
    await rm(run.capture, { recursive: true });
    const response = await run.read('completed');
    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({
      error: expect.stringContaining('recorded workflow source is unavailable'),
    });
  });
});
