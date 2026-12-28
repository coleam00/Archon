// @archon-test-isolated
/** What a run records of the warnings its worktree's creation left. */
import { makeDeps, makePlatform } from './child-runs/test-utils';
import { InMemoryStore } from './child-runs/test-store';
import { afterEach, beforeEach, expect, it, type mock } from 'bun:test';
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { removeTempTree } from '@archon/paths/test-utils';
import { executeWorkflow } from './executor';
import type { WorkflowRun } from './schemas/workflow-run';
import type { IWorkflowStore } from './store';
import { discoverWorkflows } from './workflow-discovery';

let cwd: string;
const originalArchonHome = process.env.ARCHON_HOME;

beforeEach(async () => {
  cwd = await mkdtemp(join(tmpdir(), 'archon-run-start-'));
  process.env.ARCHON_HOME = join(cwd, 'home');
  await mkdir(join(cwd, '.archon', 'workflows'), { recursive: true });
  await writeFile(
    join(cwd, '.archon', 'workflows', 'plain.yaml'),
    'name: plain\ndescription: plain\nnodes:\n  - id: work\n    bash: echo done\n'
  );
});

afterEach(async () => {
  await removeTempTree(cwd);
  if (originalArchonHome === undefined) delete process.env.ARCHON_HOME;
  else process.env.ARCHON_HOME = originalArchonHome;
});

/** Run the workflow with one creation warning and read back where it was told. */
async function startWarned(store: InMemoryStore, warning: string) {
  const { workflows } = await discoverWorkflows(cwd, { loadDefaults: false });
  const workflow = workflows.find(entry => entry.workflow.name === 'plain')?.workflow;
  if (!workflow) throw new Error('workflow not discovered');
  const platform = makePlatform();
  const result = await executeWorkflow(
    makeDeps(store),
    platform,
    'conv-plat',
    cwd,
    workflow,
    'goal',
    { conversationId: 'conv-db' },
    { baseBranch: 'main', creationWarnings: [warning] }
  );
  const run: WorkflowRun | undefined = [...store.runs.values()][0];
  if (!run) throw new Error('no run started');
  const log = await readFile(join(run.output_root ?? '', 'logs', `${run.id}.jsonl`), 'utf8');
  return {
    run,
    success: result.success,
    sent: (platform.sendMessage as ReturnType<typeof mock>).mock.calls.map(call => String(call[1])),
    transcript: log
      .trim()
      .split('\n')
      .map(line => JSON.parse(line) as { type: string; content?: string })
      .filter(row => row.type === 'notice')
      .map(row => row.content),
  };
}

it.each([
  ['longer than a notice', `The worktree at /${'a'.repeat(300)} is still locked`],
  ['on two lines', 'The worktree is still locked.\nUnlock it.'],
])(
  'a creation warning %s leaves a notice naming the transcript that has it',
  async (_, warning) => {
    const store = new InMemoryStore();
    const { run, success, sent, transcript } = await startWarned(store, warning);
    expect(success).toBe(true);
    expect(store.events.filter(e => e.event_type === 'workflow_notice').map(e => e.data)).toEqual([
      {
        text: expect.stringContaining(`archon workflow logs ${run.id}`),
        node: null,
        labels: { kind: 'worktree_creation_warning' },
      },
    ]);
    expect(transcript).toEqual([warning]);
    expect(sent.filter(text => text.includes(warning))).toHaveLength(1);
  }
);

it.each([
  ['fails', () => Promise.reject(new Error('disk full'))],
  ['never ends', () => new Promise<never>(() => undefined)],
])('a notice write that %s neither fails nor delays the run', async (_, write) => {
  const store = new InMemoryStore();
  const record = store.createWorkflowEvent;
  let attempts = 0;
  store.createWorkflowEvent = ((data): Promise<void> => {
    if (data.event_type !== 'workflow_notice') return record(data);
    attempts++;
    return write();
  }) satisfies IWorkflowStore['createWorkflowEvent'];
  const { run, success, transcript } = await startWarned(store, 'The worktree is still locked.');
  expect(attempts).toBe(1);
  expect(success).toBe(true);
  expect(run.status).toBe('completed');
  expect(transcript).toEqual(['The worktree is still locked.']);
});
