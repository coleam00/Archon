import { afterAll, afterEach, beforeEach, expect, test } from 'bun:test';
import { Window } from 'happy-dom';
import { act } from 'react';
import { createMemoryRouter, RouterProvider } from 'react-router';
import { invalidate, set } from './console/store/cache';
import { K } from './console/store/keys';
import { toDetailRun } from './console/primitives/run';
import { detailRun, listedRun, type ListedRun } from './console/primitives/run.test-fixtures';
import { toWorkflow } from './console/primitives/workflow';
import { continuePath, rerunPath, startRunPath } from './console/lib/rerun';
import { RunsPage } from './console/routes/RunsPage';

const dom = new Window({ url: 'http://localhost' });
const globals = {
  window: dom,
  document: dom.document,
  localStorage: dom.localStorage,
  HTMLElement: dom.HTMLElement,
  KeyboardEvent: dom.KeyboardEvent,
  requestAnimationFrame: dom.requestAnimationFrame.bind(dom),
  IS_REACT_ACT_ENVIRONMENT: true,
};
const descriptors = new Map(
  Object.keys(globals).map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)])
);
for (const [key, value] of Object.entries(globals)) {
  Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
}
const { createRoot } = await import('react-dom/client');
let root: ReturnType<typeof createRoot> | undefined;
let router: ReturnType<typeof createMemoryRouter> | undefined;
const container = document.createElement('div');
const projectCwd = '/draft-rerun-test';
const originalFetch = globalThis.fetch;
let started: Record<string, unknown>[] = [];
/** Resolves when the runs feed may answer; a test that holds it sees the feed loading. */
let feedAnswers: Promise<void> = Promise.resolve();
let feedFails = false;
let feedRuns: ListedRun[] = [];
/** The feed holds only completed runs. */
const feedCounts = () => ({
  all: feedRuns.length,
  running: 0,
  completed: feedRuns.length,
  failed: 0,
  cancelled: 0,
  pending: 0,
  paused: 0,
});
let detailRequests: string[] = [];
let detailFails = false;
/** How the workflows list answers when no test `offer`ed it; null leaves it loading. */
let workflowsAnswer: (() => Response) | null = null;

beforeEach(() => {
  started = [];
  feedAnswers = Promise.resolve();
  feedFails = false;
  feedRuns = [];
  detailRequests = [];
  detailFails = false;
  workflowsAnswer = null;
  // The project is warm, as it is when the run detail page sent the operator here; the
  // runs feed is not, so it loads after the page mounts.
  set(K.project('p1'), {
    id: 'p1',
    name: 'demo',
    path: projectCwd,
    defaultBranch: 'dev',
    repositoryUrl: null,
    lastSyncedAt: null,
    kind: 'repo',
  });
  globalThis.fetch = Object.assign(
    async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.startsWith('/api/dashboard/runs')) {
        await feedAnswers;
        return feedFails
          ? Response.json({ error: 'feed down' }, { status: 500 })
          : Response.json({ runs: feedRuns, counts: feedCounts(), total: feedRuns.length });
      }
      if (url.startsWith('/api/dashboard/starts'))
        return Response.json({ waiting: [], refused: { starts: [], total: 0 } });
      if (url.startsWith('/api/runs/attention'))
        return Response.json({ runs: [], items: [], answerRefusals: [] });
      if (url === '/api/workflows/runs/run-1') {
        detailRequests.push(url);
        return detailFails
          ? Response.json({ error: 'detail unavailable' }, { status: 500 })
          : Response.json({
              run: detailRun({
                id: 'run-1',
                workflow_name: 'build',
                codebase_id: 'p1',
                status: 'completed',
                started_at: '2026-11-24T10:00:00Z',
                completed_at: '2026-11-24T10:05:00Z',
                supplied_inputs: { issue: '42' },
              }),
              events: [],
            });
      }
      // A test that does not `offer` workflows sees their list still loading.
      if (url.startsWith('/api/workflows?'))
        return workflowsAnswer === null ? new Promise<Response>(() => {}) : workflowsAnswer();
      if (url === '/api/run/start') {
        const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
        started.push({ ...body, url });
        return Response.json({
          receiptId: 'r1',
          workflowName: body.workflow,
          status: 'admitted',
          runId: null,
        });
      }
      throw new Error(`Unexpected request: ${url}`);
    },
    { preconnect: originalFetch.preconnect }
  );
  document.body.append(container);
});

afterEach(async () => {
  await act(async () => root?.unmount());
  root = undefined;
  router?.dispose();
  container.remove();
  invalidate(K.workflows(projectCwd));
  invalidate(K.project('p1'));
  invalidate(K.runs('p1'));
  globalThis.fetch = originalFetch;
});

afterAll(async () => {
  await dom.happyDOM.close();
  for (const [key, descriptor] of descriptors) {
    if (descriptor) Object.defineProperty(globalThis, key, descriptor);
    else Reflect.deleteProperty(globalThis, key);
  }
});

type OfferedInput = NonNullable<Parameters<typeof toWorkflow>[0]['workflow']['inputs']>[string];

/** The workflows the card offers now; `inputs` is each one's current declaration. */
function offer(
  ...workflows: { name: string; inputs: Record<string, OfferedInput>; includeOnly?: boolean }[]
) {
  set(K.workflows(projectCwd), {
    workflows: workflows.map(({ includeOnly, ...workflow }) =>
      toWorkflow({ workflow, source: 'project', includeOnly })
    ),
    recommended: [],
    notStartable: [],
  });
}

function rerunLink(run: { message: string; supplied: Record<string, string> }): string {
  const original = toDetailRun(
    detailRun({
      id: 'run-1',
      workflow_name: 'build',
      codebase_id: 'p1',
      status: 'completed',
      started_at: '2026-11-24T10:00:00Z',
      user_message: run.message,
      supplied_inputs: run.supplied,
    })
  );
  return rerunPath({ ...original, projectId: 'p1' });
}

async function follow(link: string): Promise<void> {
  const memory = createMemoryRouter([{ path: '/console/p/:projectId', element: <RunsPage /> }], {
    initialEntries: [link],
  });
  router = memory;
  root = createRoot(container);
  await act(async () => root?.render(<RouterProvider router={memory} />));
}

/** Follow the Re-run link of a run of `build` started with `message` and `supplied`. */
async function rerun(run: { message: string; supplied: Record<string, string> }): Promise<void> {
  await follow(rerunLink(run));
}

function field(name: string): HTMLInputElement | null {
  const label = [...container.querySelectorAll('label')].find(l => l.textContent?.startsWith(name));
  return label?.querySelector('input') ?? null;
}

async function click(button: HTMLElement | null | undefined): Promise<void> {
  if (!button) throw new Error('Missing button');
  await act(async () => button.click());
}

async function pick(workflow: string): Promise<void> {
  await click(container.querySelector<HTMLElement>('[data-keymap-workflow-trigger]'));
  await click(
    [...document.querySelectorAll<HTMLElement>('[role="option"]')].find(o =>
      o.textContent?.includes(workflow)
    )
  );
}

function shownOnPicker(): string | null | undefined {
  return container.querySelector('[data-keymap-workflow-trigger]')?.textContent;
}

async function pressEnter(): Promise<void> {
  const textarea = container.querySelector('textarea');
  if (!textarea) throw new Error('Missing textarea');
  await act(async () => {
    textarea.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
  });
}

function startButton(): HTMLButtonElement | undefined {
  return [...container.querySelectorAll('button')].find(b =>
    b.textContent?.startsWith('Start run')
  );
}

async function start(): Promise<Record<string, unknown> | undefined> {
  await click(startButton());
  return started[0];
}

async function settle(): Promise<void> {
  await act(async () => new Promise(resolve => setTimeout(resolve, 0)));
}

/** A list row: a list response never carries a run's supplied inputs. */
function serveSummaryList(): void {
  feedRuns = [
    listedRun({
      id: 'run-1',
      workflow_name: 'build',
      codebase_id: 'p1',
      started_at: '2026-11-24T10:00:00Z',
      completed_at: '2026-11-24T10:05:00Z',
    }),
  ];
}

// `a-other` sorts first, so the card's default pick competes with the re-run's workflow.
test('an inputs-only run re-runs with its supplied input filled and its defaulted one left empty', async () => {
  offer(
    { name: 'a-other', inputs: { issue: {} } },
    { name: 'build', inputs: { issue: {}, notes: { default: 'from-default' } } }
  );
  await rerun({ message: '', supplied: { issue: '42' } });

  expect(field('issue')?.value).toBe('42');
  expect(field('notes')?.value).toBe('');
  expect(router?.state.location.search).toBe('');
  const body = await start();
  expect(body?.message).toBe('');
  expect(body?.inputs).toEqual({ issue: '42' });
});

test('a re-run restores the message and drops an input the workflow no longer declares', async () => {
  offer({ name: 'build', inputs: { notes: {} } });
  await rerun({ message: 'fix the flaky test', supplied: { issue: '42', notes: 'be brief' } });

  expect(container.querySelector('textarea')?.value).toBe('fix the flaky test');
  const body = await start();
  expect(body?.message).toBe('fix the flaky test');
  expect(body?.inputs).toEqual({ notes: 'be brief' });
});

test('confirming the workflow keeps the re-run inputs; picking another discards them, also after picking back', async () => {
  offer({ name: 'a-other', inputs: { issue: {} } }, { name: 'build', inputs: { issue: {} } });
  await rerun({ message: '', supplied: { issue: '42' } });
  expect(field('issue')?.value).toBe('42');
  await pick('build');
  expect(field('issue')?.value).toBe('42');

  await pick('a-other');
  expect(field('issue')?.value).toBe('');
  await pick('build');
  expect(field('issue')?.value).toBe('');
  const body = await start();
  expect(body?.inputs).toBeUndefined();
});

test('while the feed loads, the page says so instead of counting no active runs, and keeps the re-run', async () => {
  offer({ name: 'build', inputs: { issue: {} } });
  let answer = (): void => {};
  feedAnswers = new Promise(resolve => {
    answer = resolve;
  });
  await rerun({ message: '', supplied: { issue: '42' } });

  expect(container.textContent).toContain('Loading…');
  expect(container.textContent).not.toContain('Active0');
  expect(field('issue')?.value).toBe('42');

  await act(async () => answer());
  expect(container.textContent).not.toContain('Loading…');
  expect(container.textContent).toContain('Active0');
  expect(field('issue')?.value).toBe('42');
});

test('the card does not start a re-run until it knows the workflow declares its inputs', async () => {
  await rerun({ message: '', supplied: { issue: '42' } });

  expect(startButton()?.disabled).toBe(true);
  await pressEnter();
  expect(started).toEqual([]);
});

test('re-running a summary list row reads the detail first and restores its supplied inputs', async () => {
  offer({ name: 'build', inputs: { issue: {} } });
  serveSummaryList();
  await follow('/console/p/p1');
  await click(
    [...container.querySelectorAll('button')].find(button =>
      button.textContent?.startsWith('Completed')
    )
  );

  const rerunButton = container.querySelector<HTMLButtonElement>('button[aria-label="Rerun"]');
  expect(rerunButton).not.toBeNull();
  await click(rerunButton);
  await settle();

  expect(detailRequests).toEqual(['/api/workflows/runs/run-1']);
  expect(field('issue')?.value).toBe('42');
  const body = await start();
  expect(body?.inputs).toEqual({ issue: '42' });
});

test('a failed detail read for a summary re-run stays on the list and shows the error', async () => {
  offer({ name: 'build', inputs: { issue: {} } });
  serveSummaryList();
  detailFails = true;
  await follow('/console/p/p1');
  await click(
    [...container.querySelectorAll('button')].find(button =>
      button.textContent?.startsWith('Completed')
    )
  );

  await click(container.querySelector<HTMLButtonElement>('button[aria-label="Rerun"]'));
  await settle();

  expect(detailRequests).toEqual(['/api/workflows/runs/run-1']);
  expect(field('issue')).toBeNull();
  expect(container.querySelector('[role="alert"]')?.textContent).toContain('detail unavailable');
});

test('a re-run without a message replaces the message already in the card', async () => {
  offer({ name: 'build', inputs: { issue: {} } });
  await rerun({ message: 'an earlier request', supplied: {} });
  expect(container.querySelector('textarea')?.value).toBe('an earlier request');

  await act(async () => router?.navigate(rerunLink({ message: '', supplied: { issue: '42' } })));
  expect(container.querySelector('textarea')?.value).toBe('');
  const body = await start();
  expect(body?.message).toBe('');
  expect(body?.inputs).toEqual({ issue: '42' });
});

test('when the feed fails to load, the re-run card stays with its inputs beside the error', async () => {
  offer({ name: 'build', inputs: { issue: {} } });
  feedFails = true;
  await rerun({ message: '', supplied: { issue: '42' } });

  expect(container.textContent).toContain('Could not load runs.');
  expect(field('issue')?.value).toBe('42');
});

test('after the workflows fail to load, Retry loads them and the re-run starts with its inputs', async () => {
  workflowsAnswer = () => Response.json({ error: 'workflows down' }, { status: 500 });
  await rerun({ message: '', supplied: { issue: '42' } });

  const failure = (): HTMLElement | null =>
    [...container.querySelectorAll<HTMLElement>('[role="alert"]')].find(alert =>
      alert.textContent?.includes('Could not load workflows')
    ) ?? null;
  const retry = (): HTMLElement | undefined =>
    [...(failure()?.querySelectorAll<HTMLElement>('button') ?? [])].find(
      button => button.textContent === 'Retry'
    );
  expect(failure()?.textContent).toContain('workflows down');
  expect(startButton()?.disabled).toBe(true);

  workflowsAnswer = () =>
    Response.json({
      workflows: [{ workflow: { name: 'build', inputs: { issue: {} } }, source: 'project' }],
      recommended: [],
      notStartable: [],
    });
  await click(retry());
  await act(async () => {});

  expect(failure()).toBeNull();
  expect(field('issue')?.value).toBe('42');
  expect(startButton()?.disabled).toBe(false);
  const body = await start();
  expect(body?.workflow).toBe('build');
  expect(body?.inputs).toEqual({ issue: '42' });
});

test('continue-with-note opens draft card in adopt mode, submits adopt + note + inputs, and clears on workflow switch', async () => {
  offer({ name: 'a-other', inputs: { work: {} } }, { name: 'archon-plan', inputs: { work: {} } });
  const prior = toDetailRun(
    detailRun({
      id: 'run-plan-abc12345',
      workflow_name: 'archon-plan',
      codebase_id: 'p1',
      status: 'completed',
      outcome: 'failed',
      displayed_outcome: 'failed',
      started_at: '2026-11-24T10:00:00Z',
      user_message: '',
      supplied_inputs: { work: '5891' },
    })
  );
  const link = continuePath({ ...prior, projectId: 'p1' });
  const memory = createMemoryRouter([{ path: '/console/p/:projectId', element: <RunsPage /> }], {
    initialEntries: [link],
  });
  router = memory;
  root = createRoot(container);
  await act(async () => root?.render(<RouterProvider router={memory} />));

  expect(container.textContent).toContain('Continuing run runplana');
  expect(field('work')?.value).toBe('5891');
  const textarea = container.querySelector('textarea');
  expect(textarea?.value).toBe('');

  // Enter decision note and submit
  await act(async () => {
    if (!textarea) throw new Error('Missing textarea');
    const setter = Object.getOwnPropertyDescriptor(dom.HTMLTextAreaElement.prototype, 'value')?.set;
    setter?.call(textarea, 'Use option A for all three questions.');
    textarea.dispatchEvent(new dom.Event('input', { bubbles: true }) as unknown as Event);
  });
  const body = await start();
  expect(body?.adopt).toBe('run-plan-abc12345');
  expect(body?.message).toBe('Use option A for all three questions.');
  expect(body?.inputs).toEqual({ work: '5891' });

  // Switching workflow clears the adoption
  await act(async () => router?.navigate(link));
  expect(container.textContent).toContain('Continuing run runplana');
  await pick('a-other');
  expect(container.textContent).not.toContain('Continuing run');
});

test('shows server refusal inline when continuing a run is rejected', async () => {
  offer({ name: 'archon-plan', inputs: { work: {} } });
  const prior = toDetailRun(
    detailRun({
      id: 'run-live-1',
      workflow_name: 'archon-plan',
      codebase_id: 'p1',
      status: 'completed',
      outcome: 'failed',
      displayed_outcome: 'failed',
      started_at: '2026-11-24T10:00:00Z',
      supplied_inputs: { work: '5891' },
    })
  );
  const original = globalThis.fetch;
  globalThis.fetch = Object.assign(
    async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url === '/api/run/start') {
        return Response.json(
          { error: "Cannot adopt run 'run-live-1': it is still running." },
          { status: 409 }
        );
      }
      return original(input, init);
    },
    { preconnect: original.preconnect }
  );

  const memory = createMemoryRouter([{ path: '/console/p/:projectId', element: <RunsPage /> }], {
    initialEntries: [continuePath({ ...prior, projectId: 'p1' })],
  });
  router = memory;
  root = createRoot(container);
  await act(async () => root?.render(<RouterProvider router={memory} />));
  await start();
  expect(container.textContent).toContain("Cannot adopt run 'run-live-1': it is still running.");
});

test('preserves unavailable continuation workflow and disables start instead of substituting a default', async () => {
  offer({ name: 'a-other', inputs: {} }, { name: 'build', inputs: {} });
  const prior = toDetailRun(
    detailRun({
      id: 'run-removed-wf',
      workflow_name: 'retired-plan',
      codebase_id: 'p1',
      status: 'completed',
      outcome: 'failed',
      displayed_outcome: 'failed',
      started_at: '2026-11-24T10:00:00Z',
      supplied_inputs: {},
    })
  );
  const memory = createMemoryRouter([{ path: '/console/p/:projectId', element: <RunsPage /> }], {
    initialEntries: [continuePath({ ...prior, projectId: 'p1' })],
  });
  router = memory;
  root = createRoot(container);
  await act(async () => root?.render(<RouterProvider router={memory} />));

  expect(container.textContent).toContain('Continuing run runremov');
  expect(container.textContent).toContain(
    'Workflow "retired-plan" is not available in this project.'
  );
  expect(shownOnPicker()).not.toContain('a-other');
  expect(startButton()?.disabled).toBe(true);
  await start();
  expect(started.length).toBe(0);
});

for (const [gone, offered] of [
  ['removed', []],
  ['include-only', [{ name: 'build', inputs: {}, includeOnly: true }]],
] as const) {
  test(`a re-run of a workflow that is ${gone} starts nothing until the operator picks one`, async () => {
    offer({ name: 'a-other', inputs: {} }, ...offered);
    await rerun({ message: 'fix the bug', supplied: {} });

    expect(container.textContent).toContain('Workflow "build" is not available in this project.');
    expect(shownOnPicker()).not.toContain('a-other');
    expect(startButton()?.disabled).toBe(true);
    await pressEnter();
    expect(started).toEqual([]);

    await pick('a-other');
    const body = await start();
    expect(body?.workflow).toBe('a-other');
    expect(body?.message).toBe('fix the bug');
  });
}

test('a missing linked workflow outlasts clearing and cancelling, and a start-run link returns to the last-used one', async () => {
  localStorage.setItem('archon.console.lastWorkflow', 'build');
  try {
    offer({ name: 'a-other', inputs: {} }, { name: 'build', inputs: {} });
    await follow(
      continuePath({ id: 'run-1', workflow: 'retired-plan', suppliedInputs: {}, projectId: 'p1' })
    );
    await click(container.querySelector<HTMLElement>('[aria-label="Clear continuation run"]'));
    expect(startButton()?.disabled).toBe(true);
    await click(container.querySelector<HTMLElement>('[aria-label="Cancel draft"]'));
    await click(container.querySelector<HTMLElement>('[title^="Start a new run"]'));
    expect(startButton()?.disabled).toBe(true);

    await act(async () => router?.navigate(startRunPath('p1', 'a new task')));
    expect((await start())?.workflow).toBe('build');
  } finally {
    localStorage.removeItem('archon.console.lastWorkflow');
  }
});

test('a start-run link fills the message and keeps the workflow the card would pick anyway', async () => {
  localStorage.removeItem('archon.console.lastWorkflow');
  offer({ name: 'a-other', inputs: {} }, { name: 'build', inputs: { target: {} } });
  const item = 'https://forge.example/acme/archon/issues/7';
  await follow(startRunPath('p1', item));

  expect(container.querySelector('textarea')?.value).toBe(item);
  expect(field('target')).toBeNull();
  expect(router?.state.location.search).toBe('');
  const body = await start();
  expect(body?.url).toBe('/api/run/start');
  expect(body?.workflow).toBe('a-other');
  expect(body?.message).toBe(item);
  expect(body?.inputs).toBeUndefined();
});

const TASK = { required: true, from: 'message', description: 'The bug to fix' } as const;

test('the message box is the field of the input the message fills, labelled with what to write', async () => {
  offer({ name: 'build', inputs: { task: TASK, issue: {} } });
  // A run started with a message records it as the input too; only the message is sent again.
  await rerun({ message: 'the bug', supplied: { task: 'the bug', issue: '42' } });

  expect(field('task')).toBeNull();
  const box = container.querySelector('textarea');
  expect(box?.value).toBe('the bug');
  const label = container.querySelector(`label[for="${box?.id ?? ''}"]`);
  expect(label?.textContent).toBe('message*The bug to fix');
  const body = await start();
  expect(body?.message).toBe('the bug');
  expect(body?.inputs).toEqual({ issue: '42' });
});

test('a re-run of a run a trigger started shows its input in the message box and sends it as the message', async () => {
  offer({ name: 'build', inputs: { task: TASK } });
  await rerun({ message: '', supplied: { task: 'from the event' } });

  expect(container.querySelector('textarea')?.value).toBe('from the event');
  const body = await start();
  expect(body?.message).toBe('from the event');
  expect(body?.inputs).toBeUndefined();
});

test('continuing a run whose message filled an input starts with an empty box', async () => {
  offer({ name: 'build', inputs: { task: TASK } });
  await follow(
    continuePath({
      id: 'run-1',
      workflow: 'build',
      suppliedInputs: { task: 'the old bug' },
      projectId: 'p1',
    })
  );
  expect(container.querySelector('textarea')?.value).toBe('');
});

test('a start refused for want of a message shows the engine text and marks the box until it is typed in', async () => {
  offer({ name: 'build', inputs: { task: TASK } });
  await rerun({ message: '', supplied: {} });
  const refusal = "Workflow 'build' needs a message.";
  globalThis.fetch = Object.assign(
    async () =>
      Response.json(
        { error: refusal, refusal: { code: 'missing_inputs', message: refusal, inputs: ['task'] } },
        { status: 400 }
      ),
    { preconnect: originalFetch.preconnect }
  );
  await click(startButton());
  await settle();

  const box = container.querySelector('textarea');
  expect(container.textContent).toContain(refusal);
  expect(box?.getAttribute('aria-invalid')).toBe('true');
  await act(async () => {
    const setter = Object.getOwnPropertyDescriptor(dom.HTMLTextAreaElement.prototype, 'value')?.set;
    setter?.call(box, 'the bug');
    box?.dispatchEvent(new dom.Event('input', { bubbles: true }) as unknown as Event);
  });
  expect(box?.hasAttribute('aria-invalid')).toBe(false);
  expect(container.textContent).not.toContain(refusal);
});

// The block sorts first and is the last-used workflow, so both ways to a default pick reach it.
test('the form neither offers nor selects an include-only workflow, and starts its includer', async () => {
  localStorage.setItem('archon.console.lastWorkflow', 'a-block');
  try {
    const block = {
      name: 'a-block',
      inputs: { implementor: { session: true } },
      includeOnly: true,
    };
    offer(block);
    await follow(startRunPath('p1', ''));
    expect(startButton()?.disabled).toBe(true);

    await act(async () => offer(block, { name: 'includer', inputs: {} }));
    expect(field('implementor')).toBeNull();
    await click(container.querySelector<HTMLElement>('[data-keymap-workflow-trigger]'));
    const options = [...document.querySelectorAll('[role="option"]')].map(o => o.textContent);
    expect(options).toHaveLength(1);
    expect(options[0]).toContain('includer');

    expect((await start())?.workflow).toBe('includer');
  } finally {
    localStorage.removeItem('archon.console.lastWorkflow');
  }
});
