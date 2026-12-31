/**
 * The rail's count after each thing an operator does to a run or an ask, with no line from a
 * stream: every action surface has to refresh the list the rail counts.
 */
import { afterEach, expect, test } from 'bun:test';
import { act, type ReactElement } from 'react';
import { MemoryRouter } from 'react-router';
import { AttentionAnswerPanel } from '../components/AttentionAnswerPanel';
import { EndStalledTurns } from '../components/EndStalledTurns';
import { ItemAsksSection, NO_ITEM_ASKS } from '../components/ItemAsksSection';
import { NeedsYouLink } from '../components/ProjectRail';
import { RunActionBar } from '../components/RunActionBar';
import { installDom } from '../factory/test-dom.test-helpers';
import { toRun, type ItemAsk, type Run } from '../primitives/run';
import { detailFixture } from '../primitives/run.test-fixtures';
import { invalidate } from '../store/cache';
import { K } from '../store/keys';

const { mount, settle } = await installDom();

const ask: ItemAsk = {
  kind: 'ask',
  ref: 'ask:a',
  project: null,
  priority: false,
  revision: 1,
  labels: {},
  pausedAt: null,
  message: 'Land it?',
  form: 'select',
  options: [{ id: 'land', label: 'Land it' }],
};

const question: Extract<NonNullable<Run['attention']>, { kind: 'attention' }> = {
  kind: 'attention',
  runId: 'run-1',
  nodeId: 'gate',
  message: 'Go on?',
  occurrence: 'p-1',
  ref: 'run-1:p-1',
  form: 'select',
  options: [{ id: 'go', label: 'Go on' }],
};

const row = {
  id: 'run-1',
  workflow_name: 'build',
  codebase_id: null,
  started_at: '2026-12-01T00:00:00.000Z',
} as const;
const paused = toRun({ ...row, status: 'paused', attention: question });
const running = toRun({ ...row, status: 'running' });
const failed = toRun({ ...row, status: 'failed' });
const stalled = toRun({
  ...row,
  status: 'running',
  metadata: {
    tool_call_attention: [
      {
        streamId: 'stream',
        nodeId: 'implement',
        provider: 'pi',
        toolCallId: 'tool',
        name: 'bash',
        title: 'bun test',
        startedAt: '2026-12-01T00:00:00.000Z',
        lastProgressAt: '2026-12-01T00:00:00.000Z',
        raisedAt: '2026-12-01T00:30:00.000Z',
        thresholdMs: 1_800_000,
      },
    ],
  },
});

const originalFetch = globalThis.fetch;
const originalConfirm = globalThis.confirm;
let unmount: (() => Promise<void>) | undefined;
afterEach(async () => {
  await unmount?.();
  unmount = undefined;
  globalThis.fetch = originalFetch;
  globalThis.confirm = originalConfirm;
  invalidate(K.attention);
});

/**
 * Serves one waiting ask until an action is posted, which gets `answer`; none after it. The read
 * of the run that a resume makes first is not the action, so the ask still waits after it.
 */
function serve(answer: () => Response): void {
  let items: ItemAsk[] = [ask];
  globalThis.fetch = Object.assign(
    async (input: RequestInfo | URL): Promise<Response> => {
      if (String(input) === '/api/runs/attention')
        return Response.json({ runs: [], items, answerRefusals: {}, lines: {} });
      if (String(input).startsWith('/api/workflows/runs/')) return Response.json(detailFixture);
      items = [];
      return answer();
    },
    { preconnect: originalFetch.preconnect }
  );
}

const cases: [string, ReactElement, string[], () => Response][] = [
  [
    'answering a run',
    <AttentionAnswerPanel run={paused} attention={question} />,
    ['Go on'],
    () => Response.json({}),
  ],
  [
    "answering an item's ask",
    <ItemAsksSection {...NO_ITEM_ASKS} groupKey="ask:a" item={undefined} asks={[ask]} />,
    ['Land it'],
    () => Response.json({}),
  ],
  [
    'ending a stalled turn',
    <EndStalledTurns runId="run-1" stalled readRun={async () => stalled} />,
    ["End the run's stalled turns…", 'Record end-turn request'],
    () =>
      Response.json({ runs: [{ runId: 'run-1', workflowName: 'build', nodes: ['implement'] }] }),
  ],
  [
    'a pause',
    <RunActionBar run={running} />,
    ['Pause'],
    () => Response.json({ runs: [{ alreadyRequested: false }] }),
  ],
  [
    'a confirmed cancel',
    <RunActionBar run={running} />,
    ['Cancel'],
    () => Response.json({ runs: [{ stop: 'stopping', cleanupWarnings: [] }] }),
  ],
  [
    'a resume',
    <RunActionBar run={failed} />,
    ['Resume'],
    () => Response.json({ runs: [{ runId: 'run-1', workflowName: 'build', from: 'failed' }] }),
  ],
  [
    'a pause the server refused',
    <RunActionBar run={running} />,
    ['Pause'],
    () => Response.json({ error: 'The run has ended.' }, { status: 409 }),
  ],
];

test.each(cases)(
  "the rail's count is read again after %s",
  async (_case, surface, labels, answer) => {
    serve(answer);
    globalThis.confirm = () => true;
    const mounted = await mount(
      <MemoryRouter>
        <nav>
          <NeedsYouLink />
        </nav>
        {surface}
      </MemoryRouter>
    );
    unmount = mounted.unmount;
    await settle();
    const rail = (): string | null | undefined =>
      mounted.container.querySelector('nav')?.textContent;
    expect(rail()).toBe('Needs you1');
    for (const label of labels) {
      const button = [...mounted.container.querySelectorAll('button')].find(
        candidate => candidate.textContent === label
      );
      if (button === undefined) throw new Error(`no ${label} button`);
      await act(async () => button.click());
      await settle();
    }
    expect(rail()).toBe('Needs you');
  }
);
