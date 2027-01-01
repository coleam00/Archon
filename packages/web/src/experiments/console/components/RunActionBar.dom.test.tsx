import { afterEach, expect, test } from 'bun:test';
import { act, useState, type ReactElement } from 'react';
import { MemoryRouter } from 'react-router';
import { installDom } from '../factory/test-dom.test-helpers';
import { runStatusLabel } from '../lib/run-status';
import { type Run, toDetailRun } from '../primitives/run';
import { detailFixture, detailRun, type DetailRun } from '../primitives/run.test-fixtures';
import { RunActionBar } from './RunActionBar';

const { mount, settle } = await installDom();

let answer: () => Response;
// A resume or a restart reads the run before it is sent; `answer` is what the action itself gets.
globalThis.fetch = Object.assign(
  async (input: RequestInfo | URL): Promise<Response> =>
    String(input).startsWith('/api/workflows/runs/') ? Response.json(detailFixture) : answer(),
  { preconnect: globalThis.fetch.preconnect }
);

let unmount: (() => Promise<void>) | undefined;
afterEach(async () => {
  await unmount?.();
  unmount = undefined;
});

const run = toDetailRun(
  detailRun({
    id: 'failed-run',
    workflow_name: 'deliver',
    codebase_id: null,
    status: 'failed',
    started_at: '2026-12-07T10:00:00.000Z',
  })
);

async function clickResume(): Promise<HTMLElement> {
  const mounted = await mount(
    <MemoryRouter>
      <RunActionBar run={run} />
    </MemoryRouter>
  );
  unmount = mounted.unmount;
  const resume = [...mounted.container.querySelectorAll('button')].find(
    b => b.textContent === 'Resume'
  );
  if (!resume) throw new Error('no Resume button');
  await act(async () => resume.click());
  await settle();
  return mounted.container;
}

const hasResume = (container: HTMLElement): boolean =>
  [...container.querySelectorAll('button')].some(b => b.textContent === 'Resume');

test('a resume refused for a held checkout says so where it was clicked and links the holder', async () => {
  const error =
    'The checkout of run failed-run is held by run holder-run-1. Resume it once that run ends.';
  answer = () =>
    Response.json(
      {
        error,
        refusal: {
          code: 'checkout_held',
          message: error,
          final: false,
          holderRunId: 'holder-run-1',
        },
      },
      { status: 409 }
    );
  const container = await clickResume();
  expect(container.textContent).toContain(error);
  const link = container.querySelector('a');
  expect(link?.getAttribute('href')).toBe('/console/r/holder-run-1');
  expect(link?.textContent).toBe('Open run holder-r');
  // Resuming can work once the holder ends.
  expect(hasResume(container)).toBe(true);
});

test('a final resume refusal shows the reason and offers Resume no more', async () => {
  const error = 'The worktree of run failed-run was removed.';
  const restartCommand = 'archon workflow restart --run failed-run';
  answer = () =>
    Response.json(
      {
        error,
        refusal: {
          code: 'checkout_released',
          message: error,
          final: true,
          gone: true,
          restartCommand,
        },
      },
      { status: 409 }
    );
  const container = await clickResume();
  expect(container.textContent).toContain(error);
  expect(container.querySelector('a')).toBeNull();
  expect(hasResume(container)).toBe(false);
});

test('an accepted resume shows what the server started', async () => {
  answer = () =>
    Response.json({ runs: [{ runId: 'failed-run', workflowName: 'deliver', from: 'failed' }] });
  const container = await clickResume();
  expect(container.querySelector('[role="status"]')?.textContent).toBe(
    'Resuming workflow: deliver'
  );
  expect(container.querySelector('.text-error')).toBeNull();
});

const runningRun = toDetailRun(
  detailRun({
    id: 'running-run',
    workflow_name: 'deliver',
    codebase_id: null,
    status: 'running',
    started_at: '2026-12-07T10:00:00.000Z',
  })
);

/** Click the button labelled `label` in a mounted tree, answering its confirmation with yes. */
async function press(container: HTMLElement, label: string): Promise<void> {
  const button = [...container.querySelectorAll('button')].find(b => b.textContent === label);
  if (!button) throw new Error(`no ${label} button`);
  const confirm = globalThis.confirm;
  globalThis.confirm = () => true;
  try {
    await act(async () => button.click());
    await settle();
  } finally {
    globalThis.confirm = confirm;
  }
}

/** Click Cancel on a run, confirming it, and return what the bar then shows. */
async function clickCancel(target: Run = runningRun): Promise<HTMLElement> {
  const mounted = await mount(
    <MemoryRouter>
      <RunActionBar run={target} />
    </MemoryRouter>
  );
  unmount = mounted.unmount;
  await press(mounted.container, 'Cancel');
  return mounted.container;
}

const hasAbandon = (container: HTMLElement): boolean =>
  [...container.querySelectorAll('button')].some(b => b.textContent === 'Abandon');

test('a cancel refusal whose next step is abandon shows the reason and offers Abandon', async () => {
  const message = 'No live owner answered for run running-run.';
  answer = () =>
    Response.json(
      {
        error: message,
        refusal: { code: 'no_owner_answered', message, runId: 'running-run', next: 'abandon' },
      },
      { status: 409 }
    );
  const container = await clickCancel();
  expect(container.textContent).toContain(message);
  expect(hasAbandon(container)).toBe(true);
});

test('a cancel refusal with no next step offers no Abandon, whatever its code', async () => {
  const message = 'Run running-run is executing in another live Archon process.';
  answer = () =>
    Response.json(
      { error: message, refusal: { code: 'not_stopped', message, runId: 'running-run' } },
      { status: 409 }
    );
  const container = await clickCancel();
  expect(container.textContent).toContain(message);
  expect(hasAbandon(container)).toBe(false);
});

test('a cancel refused because the run already finished shows the reason and offers no Abandon', async () => {
  const message = 'Run running-run finished before cancel; nothing to cancel.';
  answer = () =>
    Response.json({ error: message, refusal: { code: 'not_running', message } }, { status: 409 });
  const container = await clickCancel();
  expect(container.textContent).toContain(message);
  expect(hasAbandon(container)).toBe(false);
});

test('a refused abandon shows the refusal where it was clicked', async () => {
  const message = 'Cannot abandon run run-1: it is completed.';
  answer = () =>
    Response.json({ error: message, refusal: { code: 'not_running', message } }, { status: 409 });
  const confirm = globalThis.confirm;
  globalThis.confirm = () => true;
  const mounted = await mount(
    <MemoryRouter>
      <RunActionBar run={run} />
    </MemoryRouter>
  );
  unmount = mounted.unmount;
  const abandon = [...mounted.container.querySelectorAll('button')].find(
    b => b.textContent === 'Abandon'
  );
  if (!abandon) throw new Error('no Abandon button');
  try {
    await act(async () => abandon.click());
    await settle();
  } finally {
    globalThis.confirm = confirm;
  }
  expect(mounted.container.textContent).toContain(message);
});

const buttonsOf = (container: HTMLElement): string[] =>
  [...container.querySelectorAll('button')].map(b => b.textContent ?? '');

/** Click Pause on a running run, recording each request the bar sends, and return what it shows. */
interface Sent {
  url: string;
  init: RequestInit | undefined;
}

async function clickPause(): Promise<{ container: HTMLElement; requests: Sent[] }> {
  const requests: Sent[] = [];
  const send = globalThis.fetch;
  globalThis.fetch = Object.assign(
    async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
      requests.push({ url: String(input), init });
      return answer();
    },
    { preconnect: send.preconnect }
  );
  try {
    const mounted = await mount(
      <MemoryRouter>
        <RunActionBar run={runningRun} />
      </MemoryRouter>
    );
    unmount = mounted.unmount;
    const pause = [...mounted.container.querySelectorAll('button')].find(
      b => b.textContent === 'Pause'
    );
    if (!pause) throw new Error('no Pause button');
    await act(async () => pause.click());
    await settle();
    return { container: mounted.container, requests };
  } finally {
    globalThis.fetch = send;
  }
}

test('a running run offers Pause, which asks for the pause of that run and says it was requested', async () => {
  answer = () =>
    Response.json({
      runs: [
        {
          runId: 'running-run',
          workflowName: 'deliver',
          requestedAt: '2026-12-07T10:05:00.000Z',
          alreadyRequested: false,
        },
      ],
    });
  const { container, requests } = await clickPause();
  const posted = requests.find(r => r.url.endsWith('/api/run/pause'));
  expect(posted?.init?.method?.toUpperCase()).toBe('POST');
  expect(JSON.parse(String(posted?.init?.body))).toEqual({ run: 'running-run' });
  expect(container.querySelector('[role="status"]')?.textContent).toBe(
    'Pause requested; the run pauses when its running nodes, loop rounds and list items finish.'
  );
});

test('a pause refused because no owner answered shows the reason', async () => {
  const message = 'No live owner answered for run running-run on this host.';
  answer = () =>
    Response.json(
      { error: message, refusal: { code: 'no_owner_answered', message } },
      { status: 409 }
    );
  const { container } = await clickPause();
  expect(container.textContent).toContain(message);
  expect(container.querySelector('[role="status"]')).toBeNull();
});

test('a running run whose pause is already requested offers no Pause', async () => {
  const requested = toDetailRun(
    detailRun({
      id: 'running-run',
      workflow_name: 'deliver',
      codebase_id: null,
      status: 'running',
      started_at: '2026-12-07T10:00:00.000Z',
      operator_pause: {
        state: 'requested',
        requested: {
          at: '2026-12-07T10:05:00.000Z',
          by: null,
          byProof: null,
          via: 'web',
          fromRun: null,
        },
        pausedAt: null,
        who: 'web',
      },
    })
  );
  const mounted = await mount(
    <MemoryRouter>
      <RunActionBar run={requested} />
    </MemoryRouter>
  );
  unmount = mounted.unmount;
  expect(buttonsOf(mounted.container)).toContain('Cancel');
  expect(buttonsOf(mounted.container)).not.toContain('Pause');
});

test('a running sub-run offers no Pause and links the parent run, until it is stopping', async () => {
  const subRun = detailRun({
    id: 'sub-run',
    workflow_name: 'deliver',
    codebase_id: 'project-1',
    status: 'running',
    started_at: '2026-12-07T10:00:00.000Z',
    parent_run_id: '4f035b1e-1111-4111-8111-111111111111',
  });
  const mounted = await mount(
    <MemoryRouter>
      <RunActionBar run={toDetailRun(subRun)} />
    </MemoryRouter>
  );
  expect(buttonsOf(mounted.container)).toEqual(['Cancel']);
  expect(mounted.container.textContent).toContain('Only the root run can be paused.');
  const link = mounted.container.querySelector('a');
  expect(link?.textContent).toBe('Open parent run 4f035b1e');
  expect(link?.getAttribute('href')).toBe(
    '/console/p/project-1/r/4f035b1e-1111-4111-8111-111111111111'
  );
  await mounted.unmount();

  const stopping = await mount(
    <MemoryRouter>
      <RunActionBar
        run={toDetailRun({ ...subRun, stop_request: { at: '2026-12-07T10:05:00.000Z', by: null } })}
      />
    </MemoryRouter>
  );
  unmount = stopping.unmount;
  expect(buttonsOf(stopping.container)).toEqual([]);
  expect(stopping.container.textContent).toBe('');
});

test('a cancel says the run is stopping and which sub-runs it could not reach', async () => {
  answer = () =>
    Response.json({
      runs: [
        {
          runId: 'running-run',
          workflowName: 'deliver',
          stop: 'stopping',
          cleanupWarnings: [],
          cascadeFailures: 2,
        },
      ],
    });
  const confirm = globalThis.confirm;
  globalThis.confirm = () => true;
  try {
    const mounted = await mount(
      <MemoryRouter>
        <RunActionBar run={runningRun} />
      </MemoryRouter>
    );
    unmount = mounted.unmount;
    const cancel = [...mounted.container.querySelectorAll('button')].find(
      b => b.textContent === 'Cancel'
    );
    await act(async () => cancel?.click());
    await settle();
    const said = mounted.container.querySelector('[role="status"]')?.textContent;
    expect(said).toContain('Cancel requested');
    expect(said).toContain('2 sub-run(s) could not be stopped');
  } finally {
    globalThis.confirm = confirm;
  }
});

test('a run asked to stop reads stopping and offers neither Pause nor Cancel', async () => {
  const stopping = toDetailRun(
    detailRun({
      id: 'running-run',
      workflow_name: 'deliver',
      codebase_id: null,
      status: 'running',
      started_at: '2026-12-07T10:00:00.000Z',
      stop_request: { at: '2026-12-07T10:05:00.000Z', by: null },
    })
  );
  expect(runStatusLabel(stopping)).toBe('Running · stopping');
  const mounted = await mount(
    <MemoryRouter>
      <RunActionBar run={stopping} />
    </MemoryRouter>
  );
  unmount = mounted.unmount;
  expect(buttonsOf(mounted.container)).toEqual([]);
});

test('a paused run asked to stop offers only Abandon, and only once its owner is gone', async () => {
  const stopping = (owner_observation: 'reachable' | 'unreachable') =>
    toDetailRun(
      detailRun({
        id: 'paused-run',
        workflow_name: 'deliver',
        codebase_id: null,
        status: 'paused',
        started_at: '2026-12-07T10:00:00.000Z',
        stop_request: { at: '2026-12-07T10:05:00.000Z', by: null },
        owner_observation,
        metadata: {
          wait: {
            owner: 'node',
            nodeId: 'gate',
            kind: 'attention',
            form: 'approval',
            pauseId: 'gate-1',
            waitingSince: '2026-12-07T10:01:00.000Z',
            message: 'ok?',
          },
        },
      })
    );
  for (const [owner, label, buttons] of [
    ['reachable', 'Paused · stopping', []],
    ['unreachable', 'Paused · owner not answering', ['Abandon']],
  ] as const) {
    const run = stopping(owner);
    expect(run.wait).toBeNull();
    expect(runStatusLabel(run)).toBe(label);
    const mounted = await mount(
      <MemoryRouter>
        <RunActionBar run={run} />
      </MemoryRouter>
    );
    expect(buttonsOf(mounted.container)).toEqual([...buttons]);
    await mounted.unmount();
  }
});

const pausedRun = (raw: Partial<DetailRun>): Run =>
  toDetailRun(
    detailRun({
      id: 'paused-run',
      workflow_name: 'deliver',
      codebase_id: null,
      status: 'paused',
      started_at: '2026-12-07T10:00:00.000Z',
      ...raw,
    })
  );

const waitFacts = {
  owner: 'node',
  nodeId: 'hold',
  pauseId: 'p1',
  waitingSince: '2026-12-07T10:01:00.000Z',
} as const;
const resumeAt = '2026-12-07T12:00:00.000Z';

const subRunsWait = pausedRun({
  attention: {
    kind: 'blocked_on_children',
    runId: 'paused-run',
    nodeId: 'hold',
    childRunIds: ['child'],
  },
  metadata: { wait: { ...waitFacts, kind: 'children', childRunIds: ['child'] } },
});
const timerWait = pausedRun({ metadata: { wait: { ...waitFacts, kind: 'time', resumeAt } } });

test.each([
  [
    'at a question',
    pausedRun({
      attention: {
        kind: 'attention',
        runId: 'paused-run',
        nodeId: 'hold',
        message: 'Ship it?',
        occurrence: 'p1',
        ref: 'paused-run:p1',
        form: 'approval',
        options: [{ id: 'approve' }, { id: 'reject' }],
      },
    }),
    ['Cancel', 'Abandon'],
  ],
  ['on sub-runs', subRunsWait, ['Cancel']],
  [
    'on an event',
    pausedRun({ metadata: { wait: { ...waitFacts, kind: 'event', event: 'merged', resumeAt } } }),
    ['Cancel'],
  ],
  ['on a timer', timerWait, ['Cancel']],
  [
    'at a provider limit',
    pausedRun({
      attention: { kind: 'usage_limit', runId: 'paused-run', nodeId: 'hold', resumeAt },
    }),
    ['Cancel', 'Resume', 'Abandon'],
  ],
  [
    'by an operator',
    pausedRun({
      operator_pause: {
        state: 'paused',
        requested: {
          at: '2026-12-07T10:04:00.000Z',
          by: null,
          byProof: null,
          via: 'web',
          fromRun: null,
        },
        pausedAt: '2026-12-07T10:05:00.000Z',
        who: 'web',
      },
    }),
    ['Cancel'],
  ],
] as const)('a run paused %s offers an action that ends it', async (_, run, buttons) => {
  const mounted = await mount(
    <MemoryRouter>
      <RunActionBar run={run} />
    </MemoryRouter>
  );
  unmount = mounted.unmount;
  expect(buttonsOf(mounted.container)).toEqual([...buttons]);
});

test('cancelling a paused run a process executes says so, and still does once it reads stopping', async () => {
  const requests: { url: string; body: unknown }[] = [];
  const send = globalThis.fetch;
  globalThis.fetch = Object.assign(
    async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
      requests.push({ url: String(input), body: JSON.parse(String(init?.body)) });
      return Response.json({
        runs: [
          { runId: 'paused-run', workflowName: 'deliver', stop: 'stopping', cleanupWarnings: [] },
        ],
      });
    },
    { preconnect: send.preconnect }
  );
  let refetched: (run: Run) => void = () => undefined;
  function Page(): ReactElement {
    const [run, setRun] = useState(subRunsWait);
    refetched = setRun;
    return <RunActionBar run={run} />;
  }
  try {
    const { container, unmount: end } = await mount(
      <MemoryRouter>
        <Page />
      </MemoryRouter>
    );
    unmount = end;
    const said = (): string | null | undefined =>
      container.querySelector('[role="status"]')?.textContent;
    await press(container, 'Cancel');
    expect(requests).toEqual([{ url: '/api/run/cancel', body: { run: 'paused-run' } }]);
    expect(said()).toContain('Cancel requested');

    await act(async () =>
      refetched(pausedRun({ stop_request: { at: '2026-12-07T10:06:00.000Z', by: null } }))
    );
    expect(buttonsOf(container)).toEqual([]);
    expect(said()).toContain('Cancel requested');
  } finally {
    globalThis.fetch = send;
  }
});

test('a paused run no process executes is ended from the same bar, by the abandon the refusal names', async () => {
  const message = 'No live owner answered for run paused-run.';
  answer = () =>
    Response.json(
      {
        error: message,
        refusal: { code: 'no_owner_answered', message, runId: 'paused-run', next: 'abandon' },
      },
      { status: 409 }
    );
  const container = await clickCancel(timerWait);
  expect(container.textContent).toContain(message);
  expect(buttonsOf(container)).toEqual(['Cancel', 'Abandon']);

  const send = globalThis.fetch;
  const requests: string[] = [];
  globalThis.fetch = Object.assign(
    async (input: RequestInfo | URL): Promise<Response> => {
      requests.push(String(input));
      return Response.json({ runs: [] });
    },
    { preconnect: send.preconnect }
  );
  try {
    await press(container, 'Abandon');
    // It asks the server for the run's open restart first, which the confirmation names.
    expect(requests).toEqual(['/api/workflows/runs/paused-run', '/api/run/abandon']);
  } finally {
    globalThis.fetch = send;
  }
});

const receiptId = 'receipt-1';
const withdraw = 'archon start withdraw --start';
const pendingRestart = {
  startId: 'run-2',
  receiptId,
  status: 'pending',
  runId: null,
  withdrawCommand: `${withdraw} run-2`,
} as const;
const queuedRestart = {
  startId: 'run-2',
  receiptId,
  status: 'queued',
  runId: 'run-2',
  withdrawCommand: `${withdraw} run-2`,
} as const;
const admittedRestart = {
  startId: 'run-2',
  receiptId,
  status: 'admitted',
  runId: 'run-2',
} as const;

const restartOf = (
  of: string,
  restart: typeof pendingRestart | typeof queuedRestart | typeof admittedRestart
): DetailRun['repair'] => ({ by: 'restart', of, restart });

test.each([
  ['nothing', null, null, null],
  [
    'a pending restart',
    restartOf('failed-run', pendingRestart),
    `Its restart (run-2) waits to start. To drop it: ${withdraw} run-2`,
    null,
  ],
  [
    'a queued restart',
    restartOf('failed-run', queuedRestart),
    `Its restart (run-2) waits to start. To drop it: ${withdraw} run-2`,
    null,
  ],
  [
    'an admitted restart',
    restartOf('failed-run', admittedRestart),
    'Its restart, run-2, is under way.',
    '/console/r/run-2',
  ],
  [
    'a later restart that waits',
    restartOf('run-1', queuedRestart),
    `A later restart (run-2) waits to start. To drop it: ${withdraw} run-2`,
    null,
  ],
  [
    'a run that supersedes it',
    { by: 'run', runId: 'run-3' },
    "Run run-3 is doing this run's work again.",
    '/console/r/run-3',
  ],
  [
    'a superseding start that waits',
    { by: 'start', start: queuedRestart },
    `A superseding start (run-2) waits to start. To drop it: ${withdraw} run-2`,
    null,
  ],
] as const)(
  'a failed run whose work is done again by %s offers Resume only without one, and names it',
  async (_, repair, note, href) => {
    const mounted = await mount(
      <MemoryRouter>
        <RunActionBar
          run={toDetailRun(
            detailRun({
              id: 'failed-run',
              workflow_name: 'deliver',
              codebase_id: null,
              status: 'failed',
              started_at: '2026-12-07T10:00:00.000Z',
              repair,
            })
          )}
        />
      </MemoryRouter>
    );
    unmount = mounted.unmount;
    const { container } = mounted;
    expect(hasResume(container)).toBe(repair === null);
    expect(hasAbandon(container)).toBe(true);
    expect(container.querySelector('p')?.textContent ?? null).toBe(note);
    expect(container.querySelector('a')?.getAttribute('href') ?? null).toBe(href);
  }
);

test.each([
  ['could be resumed', null, null],
  ['cannot be resumed', 'max_iterations', { lines: ['nothing is left'], restartable: false }],
] as const)(
  'a failed run with nothing left to do that %s says so once and offers no Resume',
  async (_, resume_refusal, refused_resume) => {
    const mounted = await mount(
      <MemoryRouter>
        <RunActionBar
          run={toDetailRun(
            detailRun({
              id: 'failed-run',
              workflow_name: 'deliver',
              codebase_id: 'project-1',
              status: 'failed',
              resume_refusal,
              refused_resume: refused_resume && {
                ...refused_resume,
                lines: [...refused_resume.lines],
              },
              failure_closed: 'nothing is left',
            })
          )}
        />
      </MemoryRouter>
    );
    unmount = mounted.unmount;
    const { container } = mounted;
    expect(container.textContent?.match(/nothing is left/gi)).toHaveLength(1);
    expect([...container.querySelectorAll('button')].map(button => button.textContent)).toEqual([
      'Abandon',
      'Continue with note',
      'Re-run',
    ]);
  }
);

test('a run paused at a provider limit keeps Resume while a restart of it is open', async () => {
  const limited = pausedRun({
    attention: {
      kind: 'usage_limit',
      runId: 'paused-run',
      nodeId: 'implement',
      resumeAt: '2026-12-07T15:00:00.000Z',
    },
    open_restart: admittedRestart,
  });
  const mounted = await mount(
    <MemoryRouter>
      <RunActionBar run={limited} />
    </MemoryRouter>
  );
  unmount = mounted.unmount;
  expect(hasResume(mounted.container)).toBe(true);
});

const refusedRun = (restartable: boolean): Run =>
  toDetailRun(
    detailRun({
      id: 'failed-run',
      workflow_name: 'deliver',
      codebase_id: 'project-1',
      status: 'failed',
      attention: { kind: 'terminal', runId: 'failed-run', status: 'failed', at: null },
      resume_refusal: 'max_iterations',
      refused_resume: { lines: ['why it cannot', 'the way on'], restartable },
    })
  );

test('a failed run that cannot be resumed says why, and leads with the restart that one click makes', async () => {
  const send = globalThis.fetch;
  const requests: { url: string; body: unknown }[] = [];
  globalThis.fetch = Object.assign(
    async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
      if (String(input).startsWith('/api/workflows/runs/'))
        return Response.json({
          run: detailRun({ id: 'failed-run', status: 'failed' }),
          events: [],
        });
      requests.push({ url: String(input), body: JSON.parse(String(init?.body)) });
      return Response.json({ runs: [{ status: 'admitted', newRunId: 'run-22222' }] });
    },
    { preconnect: send.preconnect }
  );
  try {
    const mounted = await mount(
      <MemoryRouter>
        <RunActionBar run={refusedRun(true)} />
      </MemoryRouter>
    );
    unmount = mounted.unmount;
    const { container } = mounted;
    expect([...container.querySelectorAll('p')].map(line => line.textContent)).toEqual([
      'why it cannot',
      'the way on',
    ]);
    expect(buttonsOf(container)).toEqual(['Restart', 'Abandon', 'Continue with note', 'Re-run']);
    await press(container, 'Restart');
    expect(requests).toEqual([{ url: '/api/run/restart', body: { run: 'failed-run' } }]);
    expect(container.querySelector('[role="status"]')?.textContent).toContain('Restarted as');
  } finally {
    globalThis.fetch = send;
  }
});

test('a failed run whose way on is no restart says why and has no Restart', async () => {
  const mounted = await mount(
    <MemoryRouter>
      <RunActionBar run={refusedRun(false)} />
    </MemoryRouter>
  );
  unmount = mounted.unmount;
  expect(mounted.container.textContent).toContain('the way on');
  expect(buttonsOf(mounted.container)).toEqual(['Abandon', 'Continue with note', 'Re-run']);
});
