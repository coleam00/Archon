/**
 * After an answer, each surface a run is answered on says what must continue the run once the form
 * is gone, and stops saying it when the run moves on.
 */
import { afterEach, expect, test } from 'bun:test';
import { act, type ReactElement } from 'react';
import { MemoryRouter, Route, Routes } from 'react-router';
import { installDom, type Mounted } from '../factory/test-dom.test-helpers';
import { runChanged } from '../lib/changes';
import {
  attentionRun,
  detailFixture,
  detailRun,
  listedRun,
  type DetailRun,
} from '../primitives/run.test-fixtures';
import { serveRuns } from '../routes/runs-api.test-helpers';
import { invalidate, set, useEntity } from '../store/cache';
import { K } from '../store/keys';
import * as skill from '../skills';

const { mount, settle } = await installDom();
globalThis.ResizeObserver ??= class {
  observe(): void {}
  unobserve(): void {}
  disconnect(): void {}
};
// Loaded after the window exists: react-dom reads it when it loads.
const { RunDetailPage } = await import('../routes/RunDetailPage');
const { NeedsYouPage } = await import('../routes/NeedsYouPage');
const { ProjectNeedsYouPage } = await import('../routes/ProjectNeedsYouPage');
const { RunAttention } = await import('./RunAttention');

const RESUME = 'archon workflow resume --run run-1';
const NOT_SCHEDULED = {
  kind: 'not_scheduled',
  wakeWith: ['archon workflow wake --watch'],
  resumeCommand: RESUME,
};

type RunState = Pick<DetailRun, 'status' | 'attention' | 'metadata'>;

const wait = {
  owner: 'node',
  nodeId: 'gate',
  kind: 'attention',
  message: 'Go on?',
  waitingSince: '2026-12-01T00:00:00.000Z',
  pauseId: 'p-1',
} as const;
const ASKING: RunState = {
  status: 'paused',
  attention: {
    kind: 'attention',
    runId: 'run-1',
    nodeId: 'gate',
    message: 'Go on?',
    occurrence: 'p-1',
    ref: 'run-1:p-1',
    form: 'select',
    options: [{ id: 'go', label: 'Go on' }],
  },
  metadata: { wait },
};
// A sub-run: the queue lists it under its root run's item, which its own rows do not name.
const QUEUED = {
  kind: 'ask',
  ref: 'run-1:p-1',
  run: { id: 'run-1' },
  item: { id: 'item-198', projectKey: 'acme/web', key: 'issue-198' },
};
const answeredWait = { ...wait, answer: { decision: 'go', text: '' } };
const ANSWERED: RunState = {
  status: 'paused',
  attention: null,
  metadata: { wait: answeredWait },
};
// A resumed run keeps its last wait on its row.
const RESUMED: RunState = { ...ANSWERED, status: 'running' };

let state = ASKING;
let mounted: Mounted | undefined;
const restores: (() => void)[] = [];

afterEach(async () => {
  await mounted?.unmount();
  mounted = undefined;
  for (const restore of restores.splice(0).reverse()) restore();
  for (const key of [
    'run',
    'runs',
    'artifacts',
    'attention',
    'messages',
    'projects',
    'board',
    K.answeredRuns,
  ])
    invalidate(key);
});

/** Serves the run in `state`, and answers its question with `continuation`. */
function serve(continuation: object): void {
  state = ASKING;
  set(K.projects, []);
  set(K.boardOrders('p1'), []);
  const before = globalThis.fetch;
  globalThis.fetch = Object.assign(
    async (input: RequestInfo | URL): Promise<Response> => {
      const path = String(input);
      if (path === '/api/attention/answer') {
        state = ANSWERED;
        return Response.json({ answered: 'run', runId: 'run-1', continuation });
      }
      if (path.startsWith('/api/runs/attention')) {
        const asking = state.attention !== null;
        return Response.json({
          runs: asking ? [attentionRun({ ...state, codebase_id: 'p1' })] : [],
          items: asking ? [QUEUED] : [],
          answerRefusals: {},
          lines: {},
        });
      }
      if (path === '/api/workflows/runs/run-1')
        return Response.json({ ...detailFixture, run: detailRun(state), events: [] });
      if (path.startsWith('/api/artifacts/')) return Response.json({ files: [], unreadable: [] });
      throw new Error(`the test fetched ${path}`);
    },
    { preconnect: before.preconnect }
  );
  restores.push(() => {
    globalThis.fetch = before;
  });
  restores.push(serveRuns(() => [listedRun({ ...state, codebase_id: 'p1' })]).restore);
}

/** The runs list's card content, over the same read of the runs as the page makes. */
function ListedRunAttention(): ReactElement | null {
  const { data } = useEntity(K.activeRuns('all'), () => skill.listActiveRuns());
  const run = data?.runs[0];
  return run === undefined ? null : <RunAttention run={run} />;
}

async function open(path: string): Promise<HTMLElement> {
  mounted = await mount(
    <MemoryRouter initialEntries={[path]}>
      <Routes>
        <Route path="/run/:runId" element={<RunDetailPage />} />
        <Route path="/needs-you" element={<NeedsYouPage />} />
        <Route path="/console/p/:projectId/needs-you" element={<ProjectNeedsYouPage />} />
        <Route path="/list" element={<ListedRunAttention />} />
      </Routes>
    </MemoryRouter>
  );
  const { container } = mounted;
  await until(() => answerButton(container) !== undefined);
  return container;
}

const answerButton = (root: HTMLElement): HTMLButtonElement | undefined =>
  [...root.querySelectorAll('button')].find(button => button.textContent === 'Go on');

/** Lets the reads an action started land; what did not come true by then, the test asserts on. */
async function until(holds: () => boolean): Promise<void> {
  for (let tick = 0; tick < 50 && !holds(); tick++) await settle();
}

const shows = (root: HTMLElement, text: string): boolean =>
  root.textContent?.includes(text) === true;

async function answer(root: HTMLElement): Promise<void> {
  const button = answerButton(root);
  if (button === undefined) throw new Error('no answer button');
  await act(async () => button.click());
  await until(() => answerButton(root) === undefined);
  expect(answerButton(root)).toBeUndefined();
}

test.each(['/run/run-1', '/needs-you', '/console/p/p1/needs-you?item=198', '/list'])(
  'on %s the command that continues an answered run outlives its form, until the run moves on',
  async path => {
    serve(NOT_SCHEDULED);
    const root = await open(path);
    expect(root.textContent).not.toContain(RESUME);
    await answer(root);
    await until(() => shows(root, RESUME));
    expect(root.textContent).toContain(RESUME);
    expect(root.textContent).toContain(NOT_SCHEDULED.wakeWith[0]);

    state = RESUMED;
    await act(async () => runChanged('run-1'));
    await until(() => !shows(root, RESUME));
    expect(root.textContent).not.toContain(RESUME);
  }
);

test('a run that a waker continues gets no notice', async () => {
  serve({ kind: 'scheduled' });
  const root = await open('/run/run-1');
  await answer(root);
  expect(root.querySelector('[data-answered-run]')).toBeNull();
});
