/** Active runs in every state both run views draw, for the Cards and the Rows tests alike. */
import type { Run } from '../primitives/run';

type Progress = NonNullable<Run['progress']>;
type Step = Progress['steps'][number];

export const minutesAgo = (minutes: number): string =>
  new Date(Date.now() - minutes * 60_000).toISOString();

/** Visible text: the markup with its tags removed. */
export const visible = (html: string): string => html.replace(/<[^>]+>/g, '');

export const done = (node_id: string, model?: string): Step => ({
  node_id,
  state: 'completed',
  duration_ms: 83_000,
  ...(model !== undefined ? { provider: 'claude', model, tier: 'medium' } : { command: true }),
});

export const running = (node_id: string, provider: string, model: string): Step => ({
  node_id,
  state: 'running',
  provider,
  model,
  tier: 'large',
  effort: 'high',
});

const pending = (node_id: string): Step => ({ node_id, state: 'pending' });

export function progressOf(overrides: Partial<Progress> = {}): Progress {
  return {
    steps: [
      done('triage', 'sonnet'),
      done('plan', 'sonnet'),
      running('implement', 'claude', 'opus'),
      ...['pr', 'review', 'ci', 'report'].map(pending),
    ],
    silent_by_design: false,
    last_observed_at: minutesAgo(4),
    last_message: {
      node_id: 'implement',
      at: minutesAgo(4),
      text: ['Reading the failing test.', 'Then the parser.'].join('\n'),
    },
    branch: 'archon/task-42',
    base_branch: 'dev',
    ...overrides,
  };
}

/**
 * The runs, built when called: a test file calls this once at load, so the "minutes ago"
 * each run recorded is measured from that file's start, not from whichever file in the
 * run first loaded this module.
 */
export function activeRuns() {
  /** A running run on no item, with no progress served: the minimum a view can draw. */
  const bareRun: Run = {
    id: '0f3a9c1e-run',
    projectId: null,
    projectName: 'Archon',
    cost: null,
    tokens: null,
    conversationId: null,
    conversationPlatformId: null,
    workerPlatformId: null,
    workflow: 'archon-ship',
    origin: 'cli',
    status: 'running',
    attention: null,
    outcome: null,
    terminalRecord: null,
    resumeRefusal: null,
    startedAt: '2026-09-01T10:00:00.000Z',
    finishedAt: null,
    workingPath: null,
    userMessage: 'Implement the change',
    activeNodes: ['implement'],
    queuedNodes: [],
  };

  /** A titled item, seven steps, at step 3 on one model, with a worktree. A running list row has no cost. */
  const titledRun: Run = {
    ...bareRun,
    itemKey: 'issue-42',
    itemTitle: '#42 Fix the parser',
    workingPath: '/work/trees/task-42',
    progress: progressOf(),
  };

  /** The same run paused, so its row has the total stored at the pause. */
  const pausedRun: Run = {
    ...titledRun,
    status: 'paused',
    cost: { usd: 1.5, certainty: 'may_be_partial' },
  };

  const keyOnlyRun: Run = { ...titledRun, itemTitle: null };

  const noItemRun: Run = { ...titledRun, itemKey: null, itemTitle: null };

  /** Parallel steps on two models (one of them twice). */
  const parallelRun: Run = {
    ...titledRun,
    activeNodes: ['code', 'tests', 'docs'],
    progress: progressOf({
      steps: [
        done('scope', 'opus'),
        running('code', 'claude', 'opus'),
        running('tests', 'claude', 'sonnet'),
        running('docs', 'claude', 'sonnet'),
        pending('publish'),
      ],
    }),
  };

  /** In a shell command: the step records no model, and no agent message yet. */
  const commandRun: Run = {
    ...keyOnlyRun,
    activeNodes: ['build'],
    progress: progressOf({
      steps: [
        done('route', 'sonnet'),
        done('checkout'),
        { node_id: 'build', state: 'running', command: true },
        pending('report'),
      ],
      silent_by_design: true,
      last_observed_at: minutesAgo(12),
      last_message: null,
    }),
  };

  const quietRun: Run = {
    ...titledRun,
    progress: progressOf({ last_observed_at: minutesAgo(13) }),
  };

  /** Just started: no step recorded yet. */
  const startingRun: Run = {
    ...keyOnlyRun,
    activeNodes: [],
    progress: progressOf({ steps: [], last_message: null, last_observed_at: minutesAgo(0) }),
  };

  /** No agent message, on a step that is not a shell command. */
  const unreportedRun: Run = {
    ...titledRun,
    progress: progressOf({ last_message: null }),
  };

  /** A paused run whose attention wait the operator answers inline. */
  const attentionRun: Run = {
    ...bareRun,
    status: 'paused',
    attention: {
      kind: 'attention',
      runId: bareRun.id,
      nodeId: 'hold',
      message: 'Rotate the key',
      occurrence: 'p-hold',
      ref: `${bareRun.id}:p-hold`,
      form: 'message',
      options: [],
    },
    wait: {
      kind: 'attention',
      nodeId: 'hold',
      message: 'Rotate the key',
      waitingSince: '2026-10-12T00:00:00.000Z',
      pauseId: 'p-hold',
    },
  };
  return {
    bareRun,
    titledRun,
    pausedRun,
    keyOnlyRun,
    noItemRun,
    parallelRun,
    commandRun,
    quietRun,
    startingRun,
    unreportedRun,
    attentionRun,
  };
}
