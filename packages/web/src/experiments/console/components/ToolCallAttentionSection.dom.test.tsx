import { afterAll, beforeAll, expect, test } from 'bun:test';
import { act, useState, type ReactElement } from 'react';
import { MemoryRouter } from 'react-router';
import { installDom } from '../factory/test-dom.test-helpers';
import { type Run, toDetailRun } from '../primitives/run';
import { detailRun } from '../primitives/run.test-fixtures';
import { set, invalidate } from '../store/cache';
import { K } from '../store/keys';
import type { HealthResponse } from '../skills/settings';
import { ActiveRunCard } from './ActiveRunCard';
import { RunDetailHeader } from './RunDetailHeader';
import { ToolCallAttentionSection } from './ToolCallAttentionSection';

const { mount, settle } = await installDom();

// Read by both views; held so that only the action under test makes a request.
beforeAll(() => set(K.health, { is_docker: true } as HealthResponse));
afterAll(() => invalidate(K.health));

const now = new Date();
const stalledCall = {
  streamId: 'stream',
  nodeId: 'implement',
  provider: 'pi',
  toolCallId: 'tool',
  name: 'bash',
  title: 'bun test',
  startedAt: new Date(now.getTime() - 55 * 60_000).toISOString(),
  lastProgressAt: new Date(now.getTime() - 55 * 60_000).toISOString(),
  raisedAt: new Date(now.getTime() - 30 * 60_000).toISOString(),
  thresholdMs: 1_800_000,
};

function stalledRun(lastActivityAt: string | null, calls: (typeof stalledCall)[] = [stalledCall]) {
  return toDetailRun(
    detailRun({
      id: 'run-1',
      workflow_name: 'build',
      codebase_id: null,
      status: 'running',
      started_at: new Date(now.getTime() - 60 * 60_000).toISOString(),
      last_activity_at: lastActivityAt,
      metadata: { tool_call_attention: calls },
    })
  );
}

const runPage = (run: Run): ReactElement => (
  <MemoryRouter>
    <RunDetailHeader run={run} projectName="Archon" projectId={undefined} />
  </MemoryRouter>
);

/** The text of every live status region, so a result is checkable where focus does not move. */
function statusText(container: HTMLElement): string {
  return [...container.querySelectorAll('[role="status"]')]
    .map(element => element.textContent ?? '')
    .join('\n');
}

function button(container: HTMLElement, text: string): HTMLButtonElement {
  const found = [...container.querySelectorAll('button')].find(
    candidate => candidate.textContent === text
  );
  if (!found) throw new Error(`No button '${text}'`);
  return found;
}

test('a stall reads as one on the run card and the run page, however recently the run was active', async () => {
  const run = stalledRun(now.toISOString());
  const views: ReactElement[] = [
    <ActiveRunCard key="card" run={run} />,
    <RunDetailHeader key="page" run={run} projectName="Archon" projectId={undefined} />,
  ];
  for (const view of views) {
    const mounted = await mount(<MemoryRouter>{view}</MemoryRouter>);
    try {
      const label = [...mounted.container.querySelectorAll('span')].find(
        each => each.textContent === 'Running · stalled'
      );
      expect(label?.className).toContain('text-warning');
      expect(statusText(mounted.container)).toContain('Stalled');
    } finally {
      await mounted.unmount();
    }
  }
});

test('a run whose owner is gone shows no stall and offers no turn to end', async () => {
  const mounted = await mount(runPage({ ...stalledRun(null), ownerObservation: 'unreachable' }));
  try {
    expect(mounted.container.textContent).not.toMatch(/stalled/i);
  } finally {
    await mounted.unmount();
  }
});

test('every open call is listed, and the run activity is stated once', async () => {
  const secondCall = {
    ...stalledCall,
    toolCallId: 'tool-2',
    title: 'bun run lint',
  };
  const mounted = await mount(
    <ToolCallAttentionSection run={stalledRun(null, [stalledCall, secondCall])} />
  );
  try {
    expect(mounted.container.firstElementChild?.className).toContain('text-warning');
    const text = mounted.container.textContent ?? '';
    expect(text).toContain('bun test');
    expect(text).toContain('bun run lint');
    expect(text.match(/Run last active|No run activity recorded/g)).toHaveLength(1);
  } finally {
    await mounted.unmount();
  }
});

test('a stale confirmation closes the prompt and keeps the server refusal visible', async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = Object.assign(
    async () =>
      Response.json(
        { error: 'The stalled tool calls changed since this request was prepared.' },
        { status: 409 }
      ),
    { preconnect: originalFetch.preconnect }
  );
  const mounted = await mount(runPage(stalledRun(now.toISOString())));
  try {
    await act(async () => button(mounted.container, "End the run's stalled turns…").click());
    await act(async () => button(mounted.container, 'Record end-turn request').click());
    await settle();
    expect(statusText(mounted.container)).toContain(
      'The stalled tool calls changed since this request was prepared.'
    );
    expect(() => button(mounted.container, 'Record end-turn request')).toThrow();
    expect(button(mounted.container, "End the run's stalled turns…")).toBeDefined();
  } finally {
    globalThis.fetch = originalFetch;
    await mounted.unmount();
  }
});

test('a cleared-stall refusal also closes the confirmation', async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = Object.assign(
    async () =>
      Response.json(
        { error: 'Run has no stalled tools or background work to end' },
        { status: 409 }
      ),
    { preconnect: originalFetch.preconnect }
  );
  const mounted = await mount(runPage(stalledRun(now.toISOString())));
  try {
    await act(async () => button(mounted.container, "End the run's stalled turns…").click());
    await act(async () => button(mounted.container, 'Record end-turn request').click());
    await settle();
    expect(statusText(mounted.container)).toContain(
      'Run has no stalled tools or background work to end'
    );
    expect(() => button(mounted.container, 'Record end-turn request')).toThrow();
    expect(button(mounted.container, "End the run's stalled turns…")).toBeDefined();
  } finally {
    globalThis.fetch = originalFetch;
    await mounted.unmount();
  }
});

test('keep waiting records nothing, and the confirmed action sends one request', async () => {
  const requests: { path: string; method: string | undefined; body: unknown }[] = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = Object.assign(
    async (input: RequestInfo | URL, init?: RequestInit) => {
      const path =
        typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      requests.push({ path, method: init?.method, body: init?.body });
      return Response.json({
        runs: [{ runId: 'run-1', workflowName: 'build', nodes: ['implement'] }],
      });
    },
    { preconnect: originalFetch.preconnect }
  );
  const mounted = await mount(runPage(stalledRun(now.toISOString())));
  try {
    await act(async () => button(mounted.container, "End the run's stalled turns…").click());
    await act(async () => button(mounted.container, 'Keep waiting').click());
    expect(requests).toEqual([]);
    expect(mounted.container.textContent).toContain('stalled turns…');

    await act(async () => button(mounted.container, "End the run's stalled turns…").click());
    await act(async () => button(mounted.container, 'Record end-turn request').click());
    await settle();
    expect(requests).toEqual([
      {
        path: '/api/run/end-turn',
        method: 'POST',
        body: JSON.stringify({
          run: 'run-1',
          stalls: [{ streamId: 'stream', toolCallId: 'tool', raisedAt: stalledCall.raisedAt }],
        }),
      },
    ]);
    expect(mounted.container.textContent).toContain('Recorded an end-turn request for implement.');
    // The result is a status message, not only text inside the rows.
    expect(statusText(mounted.container)).toContain('Recorded an end-turn request for implement.');
  } finally {
    globalThis.fetch = originalFetch;
    await mounted.unmount();
  }
});

test('a confirmation sends the stalls it opened on, not the ones a refetch brings', async () => {
  let swap: () => void = () => {};
  function Harness(): ReactElement {
    const [run, setRun] = useState(stalledRun(now.toISOString()));
    swap = () =>
      setRun(
        toDetailRun(
          detailRun({
            id: 'run-1',
            workflow_name: 'build',
            codebase_id: null,
            status: 'running',
            started_at: new Date(now.getTime() - 60 * 60_000).toISOString(),
            last_activity_at: null,
            metadata: { tool_call_attention: [{ ...stalledCall, toolCallId: 'tool-2' }] },
          })
        )
      );
    return runPage(run);
  }
  const bodies: unknown[] = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = Object.assign(
    async (_input: RequestInfo | URL, init?: RequestInit) => {
      bodies.push(init?.body);
      return Response.json({
        runs: [{ runId: 'run-1', workflowName: 'build', nodes: ['implement'] }],
      });
    },
    { preconnect: originalFetch.preconnect }
  );
  const mounted = await mount(<Harness />);
  try {
    await act(async () => button(mounted.container, "End the run's stalled turns…").click());
    // The refetch replaces the stall while the confirmation is open.
    await act(async () => swap());
    await act(async () => button(mounted.container, 'Record end-turn request').click());
    await settle();
    expect(bodies).toEqual([
      JSON.stringify({
        run: 'run-1',
        stalls: [{ streamId: 'stream', toolCallId: 'tool', raisedAt: stalledCall.raisedAt }],
      }),
    ]);
  } finally {
    globalThis.fetch = originalFetch;
    await mounted.unmount();
  }
});

test('the recorded notice survives the refetch that clears the stall list', async () => {
  let showEmpty: () => void = () => {};
  function Harness(): ReactElement {
    const [run, setRun] = useState(stalledRun(now.toISOString()));
    showEmpty = () =>
      setRun(
        toDetailRun(
          detailRun({
            id: 'run-1',
            workflow_name: 'build',
            codebase_id: null,
            status: 'running',
            started_at: new Date(now.getTime() - 60 * 60_000).toISOString(),
            last_activity_at: null,
            metadata: { tool_call_attention: [] },
          })
        )
      );
    return runPage(run);
  }
  const originalFetch = globalThis.fetch;
  globalThis.fetch = Object.assign(
    async () =>
      Response.json({ runs: [{ runId: 'run-1', workflowName: 'build', nodes: ['implement'] }] }),
    { preconnect: originalFetch.preconnect }
  );
  const mounted = await mount(<Harness />);
  try {
    await act(async () => button(mounted.container, "End the run's stalled turns…").click());
    await act(async () => button(mounted.container, 'Record end-turn request').click());
    await settle();
    await act(async () => showEmpty());
    expect(mounted.container.textContent).toContain('Recorded an end-turn request for implement.');
    expect(statusText(mounted.container)).toContain('Recorded an end-turn request for implement.');
  } finally {
    globalThis.fetch = originalFetch;
    await mounted.unmount();
  }
});
