import { afterAll, expect, jest, mock, test } from 'bun:test';
import { Window } from 'happy-dom';
import { act, useState, type ReactElement } from 'react';
import { MemoryRouter } from 'react-router';
import { NeedsYouLink } from '../components/ProjectRail';
import { invalidate, useEntity } from '../store/cache';
import { K } from '../store/keys';
import { useAttentionStreamSSE, useConversationSSE, useDashboardSSE } from './sse';

class TestEventSource {
  static instances: TestEventSource[] = [];
  static readonly CLOSED = 2;
  readyState = 1;
  onopen: (() => void) | null = null;
  onmessage: ((event: { data: string }) => void) | null = null;
  onerror: (() => void) | null = null;
  close = mock(() => {});

  constructor(readonly url: string) {
    TestEventSource.instances.push(this);
  }

  lock(locked: boolean): void {
    this.send({ type: 'conversation_lock', locked });
  }

  /** A dropped connection the browser reopens by itself, on the same EventSource. */
  reconnect(): void {
    this.readyState = 0;
    this.onerror?.();
    this.readyState = 1;
    this.onopen?.();
  }

  send(line: object): void {
    this.onmessage?.({ data: JSON.stringify(line) });
  }
}

const dom = new Window({ url: 'http://localhost' });
const globals = {
  window: dom,
  document: dom.document,
  EventSource: TestEventSource,
  IS_REACT_ACT_ENVIRONMENT: true,
};
const descriptors = new Map(
  Object.keys(globals).map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)])
);
for (const [key, value] of Object.entries(globals)) {
  Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
}
const { createRoot } = await import('react-dom/client');

afterAll(async () => {
  await dom.happyDOM.close();
  for (const [key, descriptor] of descriptors) {
    if (descriptor) Object.defineProperty(globalThis, key, descriptor);
    else Reflect.deleteProperty(globalThis, key);
  }
});

test('unlock refetches the persisted reply and updates the subscribed chat view', async () => {
  const conversationId = 'unlock-regression';
  const key = K.messages(conversationId);
  let persisted = ['User question'];
  const loadMessages = mock(async () => [...persisted]);

  function Chat(): ReactElement {
    const [locked, setLocked] = useState(false);
    useConversationSSE(conversationId, setLocked);
    const { data } = useEntity(key, loadMessages);
    return <div data-locked={locked}>{data?.join('\n')}</div>;
  }

  const container = document.createElement('div');
  document.body.append(container);
  const root = createRoot(container);
  try {
    await act(async () => root.render(<Chat />));
    expect(container.textContent).toBe('User question');
    expect(loadMessages).toHaveBeenCalledTimes(1);
    const stream = TestEventSource.instances.at(-1);
    if (!stream) throw new Error('Conversation stream was not opened');
    expect(stream.url).toBe(`/api/stream/${conversationId}`);

    await act(async () => stream.lock(true));
    expect(container.firstElementChild?.getAttribute('data-locked')).toBe('true');
    expect(loadMessages).toHaveBeenCalledTimes(1);

    persisted = [...persisted, 'Persisted assistant reply'];
    await act(async () => stream.lock(false));
    expect(loadMessages).toHaveBeenCalledTimes(2);
    expect(container.textContent).toBe('User question\nPersisted assistant reply');
    expect(container.firstElementChild?.getAttribute('data-locked')).toBe('false');
  } finally {
    await act(async () => root.unmount());
    container.remove();
    invalidate(key);
  }
  expect(TestEventSource.instances.at(-1)?.close).toHaveBeenCalledTimes(1);
});

test('the attention stream refetches on changes after its replay, and reopens on a bad cursor', async () => {
  const loadAttention = mock(async () => 'list');
  function Banner(): ReactElement {
    useAttentionStreamSSE();
    const { data } = useEntity(K.runsAttention, loadAttention);
    return <div>{data}</div>;
  }
  // The stream coalesces refetches on a 100 ms timer; fake timers fire it at once.
  const settle = async (): Promise<void> => {
    jest.advanceTimersByTime(150);
    await Promise.resolve();
  };

  const container = document.createElement('div');
  document.body.append(container);
  const root = createRoot(container);
  try {
    await act(async () => root.render(<Banner />));
    jest.useFakeTimers();
    expect(loadAttention).toHaveBeenCalledTimes(1);
    const stream = TestEventSource.instances.at(-1);
    if (!stream) throw new Error('Attention stream was not opened');
    expect(stream.url).toBe('/api/runs/attention/stream?level=protocol');

    // The open set the page's first read already holds, then `ready`: nothing to refetch.
    await act(async () => {
      stream.send({ type: 'attention', needs: 'answer', item: { kind: 'attention' } });
      stream.send({ type: 'attention', needs: 'look', item: { kind: 'stopped' } });
      stream.send({ type: 'ready', cursor: 'c1' });
      await settle();
    });
    expect(loadAttention).toHaveBeenCalledTimes(1);

    // A line that needs no one changes nothing the list shows.
    await act(async () => {
      stream.send({ type: 'attention', needs: 'nothing', item: { kind: 'usage_limit' } });
      stream.send({ type: 'terminal', needs: 'nothing' });
      await settle();
    });
    expect(loadAttention).toHaveBeenCalledTimes(1);

    await act(async () => {
      stream.send({ type: 'resolved', ref: 'ask:a1' });
      await settle();
    });
    expect(loadAttention).toHaveBeenCalledTimes(2);

    await act(async () => {
      stream.send({ type: 'attention', needs: 'answer', item: { kind: 'attention' } });
      await settle();
    });
    expect(loadAttention).toHaveBeenCalledTimes(3);

    await act(async () => {
      stream.send({ type: 'error', error: 'cursor_invalid' });
      await settle();
    });
    expect(stream.close).toHaveBeenCalledTimes(1);
    const reopened = TestEventSource.instances.at(-1);
    expect(reopened).not.toBe(stream);
    expect(loadAttention).toHaveBeenCalledTimes(4);

    // The reopened stream's replay refetches nothing more; its changes do.
    if (!reopened) throw new Error('Attention stream was not reopened');
    await act(async () => {
      reopened.send({ type: 'attention', needs: 'answer', item: { kind: 'attention' } });
      reopened.send({ type: 'ready', cursor: 'c2' });
      await settle();
    });
    expect(loadAttention).toHaveBeenCalledTimes(4);
    await act(async () => {
      reopened.send({ type: 'resolved', ref: 'ask:a2' });
      await settle();
    });
    expect(loadAttention).toHaveBeenCalledTimes(5);

    // The browser's own reconnect gets the open set and `ready` again: a replay, not news.
    await act(async () => {
      reopened.reconnect();
      reopened.send({ type: 'attention', needs: 'answer', item: { kind: 'attention' } });
      reopened.send({ type: 'ready', cursor: 'c3' });
      await settle();
    });
    expect(loadAttention).toHaveBeenCalledTimes(5);
    await act(async () => {
      reopened.send({ type: 'resolved', ref: 'ask:a3' });
      await settle();
    });
    expect(loadAttention).toHaveBeenCalledTimes(6);
  } finally {
    jest.useRealTimers();
    await act(async () => root.unmount());
    container.remove();
    invalidate(K.runsAttention);
  }
});

test('a replayed item the loaded list does not hold refetches once at ready; a held one does not', async () => {
  const loadAttention = mock(async () => ({ refs: new Set(['ask:a']) }));
  function Banner(): ReactElement {
    useAttentionStreamSSE();
    const { data } = useEntity(K.runsAttention, loadAttention);
    return <div>{data === undefined ? '' : 'list'}</div>;
  }
  // The stream coalesces refetches on a 100 ms timer; fake timers fire it at once.
  const settle = async (): Promise<void> => {
    jest.advanceTimersByTime(150);
    await Promise.resolve();
  };
  const container = document.createElement('div');
  document.body.append(container);
  const root = createRoot(container);
  try {
    await act(async () => root.render(<Banner />));
    jest.useFakeTimers();
    const stream = TestEventSource.instances.at(-1);
    if (!stream) throw new Error('Attention stream was not opened');
    // Every replayed item is one the list already holds: nothing to refetch (#244).
    await act(async () => {
      stream.send({ type: 'attention', needs: 'answer', item: { ref: 'ask:a' } });
      stream.send({ type: 'attention', needs: 'nothing', item: { ref: 'ask:quiet' } });
      stream.send({ type: 'ready', cursor: 'c1' });
      await settle();
    });
    expect(loadAttention).toHaveBeenCalledTimes(1);
    // An item opened between the list's read and the stream's open set: one refetch.
    await act(async () => {
      stream.reconnect();
      stream.send({ type: 'attention', needs: 'answer', item: { ref: 'ask:a' } });
      stream.send({ type: 'attention', needs: 'answer', item: { ref: 'ask:b' } });
      stream.send({ type: 'attention', needs: 'look', item: { ref: 'ask:c' } });
      stream.send({ type: 'ready', cursor: 'c2' });
      await settle();
    });
    expect(loadAttention).toHaveBeenCalledTimes(2);
    // A lost owner's line comes after `ready`, on every connect: only an unlisted run is news.
    await act(async () => {
      stream.send({ type: 'owner_lost', runId: 'ask:a' });
      await settle();
    });
    expect(loadAttention).toHaveBeenCalledTimes(2);
    await act(async () => {
      stream.send({ type: 'owner_lost', runId: 'run-lost' });
      await settle();
    });
    expect(loadAttention).toHaveBeenCalledTimes(3);
  } finally {
    jest.useRealTimers();
    await act(async () => root.unmount());
    container.remove();
    invalidate(K.runsAttention);
  }
});

test("the rail's badge counts every kind, and follows the attention stream and run status", async () => {
  const entry = (ref: string) => ({
    kind: 'stopped',
    ref,
    project: null,
    priority: false,
    revision: 1,
    labels: {},
    pausedAt: null,
  });
  const ask = { ...entry('ask:a'), kind: 'attention', message: 'Go?', form: 'select', options: [] };
  const lost = {
    ...entry('lost-1'),
    kind: 'owner_lost',
    run: { id: 'lost-1', workflow: 'build' },
    observedStatus: 'running',
  };
  const paused = {
    id: 'paused-1',
    workflow_name: 'plan',
    codebase_id: null,
    status: 'paused',
    started_at: '2026-12-01T00:00:00.000Z',
  };
  const stopped = { ...entry('stopped:1'), stoppedIn: { runId: 'r-1', workflow: 'build' } };
  let items: object[] = [ask, lost, stopped];
  let reads = 0;
  const originalFetch = globalThis.fetch;
  globalThis.fetch = Object.assign(
    async () => {
      reads += 1;
      return Response.json({
        runs: [paused],
        items,
        answerRefusals: {},
        lines: { 'stopped:1': ['it stopped'] },
      });
    },
    { preconnect: originalFetch.preconnect }
  );
  const onRunChanged = (): void => undefined;
  function Rail(): ReactElement {
    useDashboardSSE(onRunChanged);
    useAttentionStreamSSE();
    return (
      <MemoryRouter>
        <NeedsYouLink />
      </MemoryRouter>
    );
  }
  const container = document.createElement('div');
  document.body.append(container);
  const root = createRoot(container);
  const wait = (ms: number): Promise<void> =>
    act(async () => new Promise(resolve => setTimeout(resolve, ms)));
  const count = (): string | undefined => /\d+$/.exec(container.textContent)?.[0];
  try {
    await act(async () => root.render(<Rail />));
    await wait(0);
    expect(count()).toBe('4');
    const [dashboard, attention] = TestEventSource.instances.slice(-2);

    items = [lost, stopped];
    attention?.send({ type: 'ready', cursor: 'c1' });
    attention?.send({ type: 'resolved', ref: 'ask:a' });
    await wait(120);
    expect(count()).toBe('3');

    // Abandoning a run whose owner is gone changes its status and closes no attention line.
    items = [stopped];
    const before = reads;
    dashboard?.send({ type: 'dag_node', runId: 'lost-1' });
    await wait(0);
    expect(reads).toBe(before);
    dashboard?.send({ type: 'workflow_status', runId: 'lost-1' });
    await wait(0);
    expect(count()).toBe('2');
  } finally {
    globalThis.fetch = originalFetch;
    await act(async () => root.unmount());
    container.remove();
    invalidate(K.railAttention);
  }
});
