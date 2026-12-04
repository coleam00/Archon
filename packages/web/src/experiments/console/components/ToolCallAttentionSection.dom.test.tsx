import { expect, jest, setSystemTime, test } from 'bun:test';
import { act, useState, type ReactElement } from 'react';
import { MemoryRouter } from 'react-router';
import { installDom } from '../factory/test-dom.test-helpers';
import { toRun } from '../primitives/run';
import { set, invalidate } from '../store/cache';
import { K } from '../store/keys';
import type { HealthResponse } from '../skills/settings';
import { ActiveRunCard } from './ActiveRunCard';
import { ToolCallAttentionSection } from './ToolCallAttentionSection';

const { mount, settle } = await installDom();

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
  return toRun({
    id: 'run-1',
    workflow_name: 'build',
    codebase_id: null,
    status: 'running',
    started_at: new Date(now.getTime() - 60 * 60_000).toISOString(),
    last_activity_at: lastActivityAt,
    metadata: { tool_call_attention: calls },
  });
}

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

test('recent run activity downgrades the notice without calling the run hung', async () => {
  const mounted = await mount(
    <ToolCallAttentionSection
      run={stalledRun(new Date(now.getTime() - 60_000).toISOString())}
      allowEndTurn
    />
  );
  try {
    expect(mounted.container.firstElementChild?.className).toContain('text-text-secondary');
    expect(mounted.container.firstElementChild?.className).not.toContain('text-warning');
    expect(button(mounted.container, 'End stalled turn…').disabled).toBe(false);
  } finally {
    await mounted.unmount();
  }
});

test('the running card header and notice cross the recency threshold together', async () => {
  jest.useFakeTimers();
  const start = new Date('2026-12-04T12:00:00.000Z');
  setSystemTime(start);
  const activityAt = new Date(start.getTime() - 29 * 60_000).toISOString();
  const base = stalledRun(activityAt);
  const run = {
    ...base,
    toolCallAttention: [
      {
        ...stalledCall,
        startedAt: new Date(start.getTime() - 60 * 60_000).toISOString(),
        lastProgressAt: new Date(start.getTime() - 60 * 60_000).toISOString(),
        raisedAt: activityAt,
      },
    ],
  };
  set(K.health, { is_docker: true } as HealthResponse);
  const mounted = await mount(
    <MemoryRouter>
      <ActiveRunCard run={run} />
    </MemoryRouter>
  );
  try {
    expect(mounted.container.textContent).toContain('Running · tool calls silent');
    expect(mounted.container.textContent).toContain('recorded activity more recently');
    setSystemTime(new Date(start.getTime() + 2 * 60_000));
    await act(async () => jest.advanceTimersByTime(1000));
    expect(mounted.container.textContent).toContain('Running · tool call needs attention');
    expect(mounted.container.textContent).toContain('Tool calls have not reported progress');
  } finally {
    await mounted.unmount();
    invalidate(K.health);
    jest.useRealTimers();
    setSystemTime();
  }
});

test('a silent stall stays a warning, and the run activity is stated once', async () => {
  const secondCall = {
    ...stalledCall,
    toolCallId: 'tool-2',
    title: 'bun run lint',
  };
  const mounted = await mount(
    <ToolCallAttentionSection
      run={stalledRun(null, [stalledCall, secondCall])}
      allowEndTurn={false}
    />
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
  const mounted = await mount(
    <ToolCallAttentionSection run={stalledRun(now.toISOString())} allowEndTurn />
  );
  try {
    await act(async () => button(mounted.container, 'End stalled turn…').click());
    await act(async () => button(mounted.container, 'Record end-turn request').click());
    await settle();
    expect(statusText(mounted.container)).toContain(
      'The stalled tool calls changed since this request was prepared.'
    );
    expect(() => button(mounted.container, 'Record end-turn request')).toThrow();
    expect(button(mounted.container, 'End stalled turn…')).toBeDefined();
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
        { status: 400 }
      ),
    { preconnect: originalFetch.preconnect }
  );
  const mounted = await mount(
    <ToolCallAttentionSection run={stalledRun(now.toISOString())} allowEndTurn />
  );
  try {
    await act(async () => button(mounted.container, 'End stalled turn…').click());
    await act(async () => button(mounted.container, 'Record end-turn request').click());
    await settle();
    expect(statusText(mounted.container)).toContain(
      'Run has no stalled tools or background work to end'
    );
    expect(() => button(mounted.container, 'Record end-turn request')).toThrow();
    expect(button(mounted.container, 'End stalled turn…')).toBeDefined();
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
        success: true,
        message: 'Recorded an end-turn request for implement.',
      });
    },
    { preconnect: originalFetch.preconnect }
  );
  const mounted = await mount(
    <ToolCallAttentionSection run={stalledRun(now.toISOString())} allowEndTurn />
  );
  try {
    await act(async () => button(mounted.container, 'End stalled turn…').click());
    await act(async () => button(mounted.container, 'Keep waiting').click());
    expect(requests).toEqual([]);
    expect(mounted.container.textContent).toContain('End stalled turn');

    await act(async () => button(mounted.container, 'End stalled turn…').click());
    await act(async () => button(mounted.container, 'Record end-turn request').click());
    await settle();
    expect(requests).toEqual([
      {
        path: '/api/workflows/runs/run-1/end-turn',
        method: 'POST',
        body: JSON.stringify({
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
        toRun({
          id: 'run-1',
          workflow_name: 'build',
          codebase_id: null,
          status: 'running',
          started_at: new Date(now.getTime() - 60 * 60_000).toISOString(),
          last_activity_at: null,
          metadata: { tool_call_attention: [{ ...stalledCall, toolCallId: 'tool-2' }] },
        })
      );
    return <ToolCallAttentionSection run={run} allowEndTurn />;
  }
  const bodies: unknown[] = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = Object.assign(
    async (_input: RequestInfo | URL, init?: RequestInit) => {
      bodies.push(init?.body);
      return Response.json({
        success: true,
        message: 'Recorded an end-turn request for implement.',
      });
    },
    { preconnect: originalFetch.preconnect }
  );
  const mounted = await mount(<Harness />);
  try {
    await act(async () => button(mounted.container, 'End stalled turn…').click());
    // The refetch replaces the stall while the confirmation is open.
    await act(async () => swap());
    await act(async () => button(mounted.container, 'Record end-turn request').click());
    await settle();
    expect(bodies).toEqual([
      JSON.stringify({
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
        toRun({
          id: 'run-1',
          workflow_name: 'build',
          codebase_id: null,
          status: 'running',
          started_at: new Date(now.getTime() - 60 * 60_000).toISOString(),
          last_activity_at: null,
          metadata: { tool_call_attention: [] },
        })
      );
    return <ToolCallAttentionSection run={run} allowEndTurn />;
  }
  const originalFetch = globalThis.fetch;
  globalThis.fetch = Object.assign(
    async () =>
      Response.json({ success: true, message: 'Recorded an end-turn request for implement.' }),
    { preconnect: originalFetch.preconnect }
  );
  const mounted = await mount(<Harness />);
  try {
    await act(async () => button(mounted.container, 'End stalled turn…').click());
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
