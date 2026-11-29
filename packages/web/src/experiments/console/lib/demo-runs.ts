import type { Run } from '../primitives/run';
import type { Scope } from '../store/keys';

type Progress = NonNullable<Run['progress']>;
type Step = Progress['steps'][number];

/**
 * Demo runs injected when `?demo=1` is in the URL. Lets us eyeball the run views in
 * context against whatever real runs exist: the running ones cover every state a running
 * run can be drawn in (a titled item mid-way, parallel steps on two models, a quiet run, a
 * shell command with no message, and a run that has only just started). Ids start with
 * `demo-` so opening one, and its actions, are no-ops.
 */
export function buildDemoRuns(scope: Scope, projectName: string | null): Run[] {
  const now = Date.now();
  const iso = (secondsAgo: number): string => new Date(now - secondsAgo * 1000).toISOString();
  const project = scope === 'all' ? 'archon-core' : scope;
  const projName = projectName ?? 'archon-core';
  const base = {
    projectId: project,
    projectName: projName,
    costUsd: null as number | null,
    conversationId: null as string | null,
    conversationPlatformId: null as string | null,
    workerPlatformId: null as string | null,
    attention: null,
    outcome: null,
    terminalRecord: null,
    workingPath: null as string | null,
    userMessage: '',
    activeNodes: [] as string[],
    finishedAt: null as string | null,
  };
  const done = (node_id: string, seconds: number, model?: string, tier?: Step['tier']): Step => ({
    node_id,
    state: 'completed',
    started_at: iso(seconds + 60),
    duration_ms: seconds * 1000,
    ...(model !== undefined ? { provider: 'claude', model, tier } : { command: true }),
  });
  const running = (
    node_id: string,
    secondsAgo: number,
    model?: string,
    tier?: Step['tier']
  ): Step => ({
    node_id,
    state: 'running',
    started_at: iso(secondsAgo),
    ...(model !== undefined
      ? { provider: 'claude', model, tier, effort: 'high' }
      : { command: true }),
  });
  const pending = (...ids: string[]): Step[] => ids.map(node_id => ({ node_id, state: 'pending' }));
  const progress = (fields: Partial<Progress> & Pick<Progress, 'steps'>): Progress => ({
    silent_by_design: false,
    last_observed_at: iso(20),
    last_message: null,
    branch: null,
    base_branch: 'dev',
    ...fields,
  });
  return [
    {
      ...base,
      id: 'demo-running-1',
      workflow: 'archon-ship',
      origin: 'cli',
      status: 'running',
      startedAt: iso(26 * 60 + 3),
      costUsd: 4.82,
      itemKey: 'issue-6465',
      itemTitle: '#6465 A worktree whose creation times out in a large repository is left behind',
      userMessage: 'Fix the worktree left behind when creation times out',
      workingPath: '/demo/worktrees/fix/issue-6465',
      activeNodes: ['implement'],
      progress: progress({
        steps: [
          done('triage', 252, 'opus', 'medium'),
          done('plan', 580, 'opus', 'large'),
          running('implement', 725, 'opus', 'large'),
          ...pending('pr', 'review', 'ci', 'report'),
        ],
        last_message: {
          node_id: 'implement',
          at: iso(90),
          text: 'The clean-up now reads the porcelain status through a stream, so the 1 MiB buffer no longer cuts it off. Adding the regression test for a large repository.',
        },
        branch: 'fix/issue-6465',
      }),
    },
    {
      ...base,
      id: 'demo-running-2',
      workflow: 'archon-review',
      origin: 'web',
      status: 'running',
      startedAt: iso(8 * 60 + 41),
      costUsd: 1.37,
      itemKey: 'issue-6390',
      itemTitle: '#6390 Hide ended items from open work',
      userMessage: 'Review PR #6390',
      activeNodes: ['code', 'tests', 'docs'],
      progress: progress({
        steps: [
          done('scope', 64, 'opus', 'medium'),
          done('route', 38, 'sonnet', 'small'),
          running('code', 370, 'opus', 'large'),
          running('tests', 370, 'sonnet', 'small'),
          running('docs', 369, 'sonnet', 'small'),
          ...pending('synthesize', 'publish'),
        ],
        last_observed_at: iso(70),
        last_message: {
          node_id: 'code',
          at: iso(80),
          text: 'Two candidate findings in item-read.ts: the ended filter drops an item that still has an open ask. Checking whether a test covers it.',
        },
        branch: 'review/pr-6390',
      }),
    },
    {
      ...base,
      id: 'demo-running-3',
      workflow: 'archon-plan',
      origin: 'web',
      status: 'running',
      startedAt: iso(31 * 60 + 20),
      costUsd: 2.1,
      userMessage: 'Add a manual refresh to the forge tab',
      activeNodes: ['plan'],
      progress: progress({
        steps: [running('plan', 31 * 60 + 20, 'opus', 'large')],
        last_observed_at: iso(13 * 60 + 5),
        last_message: {
          node_id: 'plan',
          at: iso(13 * 60 + 5),
          text: 'Comparing a query flag on the existing endpoint with a new route. Reading how the 60 s cache is keyed.',
        },
      }),
    },
    {
      ...base,
      id: 'demo-running-4',
      workflow: 'archon-build-queue',
      origin: 'github',
      status: 'running',
      startedAt: iso(12 * 60 + 34),
      itemKey: 'issue-6412',
      userMessage: 'Build issue 6412',
      activeNodes: ['build'],
      progress: progress({
        steps: [
          done('route', 21, 'sonnet', 'small'),
          done('checkout', 14),
          running('build', 719),
          ...pending('check', 'report'),
        ],
        silent_by_design: true,
        last_observed_at: iso(719),
        branch: 'feat/issue-6412',
      }),
    },
    {
      ...base,
      id: 'demo-running-5',
      workflow: 'archon-intake',
      origin: 'github',
      status: 'running',
      startedAt: iso(12),
      itemKey: 'issue-6471',
      userMessage: 'Intake issue 6471',
      progress: progress({ steps: [], last_observed_at: iso(10) }),
    },
    {
      ...base,
      id: 'demo-paused-1',
      attention: {
        kind: 'awaiting_response',
        runId: 'demo-paused-1',
        respondTo: { runId: 'demo-paused-1', nodeId: 'foundation-gate' },
        message: 'Demo gate',
        occurrence: 'demo',
      },
      workflow: 'prd-intake',
      origin: 'web',
      status: 'paused',
      startedAt: iso(14 * 60 + 22),
      approval: {
        nodeId: 'foundation-gate',
        message:
          'Answer the foundation questions above. Your answers will guide the research phase.',
        completionSignaled: false,
        decisions: [{ id: 'approve' }, { id: 'reject' }],
        decisionsAuthored: false,
      },
    },
    {
      ...base,
      id: 'demo-paused-2',
      attention: {
        kind: 'awaiting_response',
        runId: 'demo-paused-2',
        respondTo: { runId: 'demo-paused-2', nodeId: 'review/approve' },
        message: 'Demo gate',
        occurrence: 'demo',
      },
      workflow: 'review',
      origin: 'slack',
      status: 'paused',
      outcome: 'succeeded',
      startedAt: iso(4 * 60 + 2),
      approval: {
        nodeId: 'review/approve',
        message: 'Approve changes before opening PR?',
        completionSignaled: false,
        decisions: [{ id: 'approve' }, { id: 'reject' }],
        decisionsAuthored: false,
      },
    },
    {
      ...base,
      id: 'demo-failed-1',
      workflow: 'test',
      origin: 'github',
      status: 'failed',
      startedAt: iso(2 * 60 + 41),
      finishedAt: iso(0),
    },
    {
      ...base,
      id: 'demo-completed-1',
      workflow: 'assist',
      origin: 'telegram',
      status: 'completed',
      outcome: 'failed',
      startedAt: iso(8 * 60 + 14),
      finishedAt: iso(0),
    },
  ] satisfies Run[];
}
