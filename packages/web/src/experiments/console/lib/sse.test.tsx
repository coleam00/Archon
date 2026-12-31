import { afterAll, expect, jest, mock, test } from 'bun:test';
import { Window } from 'happy-dom';
import { act, useState, type ReactElement } from 'react';
import { MemoryRouter } from 'react-router';
import { NeedsYouLink } from '../components/ProjectRail';
import { attentionRun } from '../primitives/run.test-fixtures';
import { NeedsYouPage } from '../routes/NeedsYouPage';
import { invalidate, useEntity } from '../store/cache';
import { K } from '../store/keys';
import { useAttentionStreamSSE, useConversationSSE, useDashboardSSE, useRunStreamSSE } from './sse';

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

/** Mounts `subscribe` beside a reader of the conversation's messages, on fake timers. */
async function countMessageReads(
  conversationId: string,
  subscribe: () => void,
  play: (
    stream: TestEventSource,
    reads: () => number,
    advance: (ms: number) => Promise<void>
  ) => Promise<void>
): Promise<void> {
  const key = K.messages(conversationId);
  const loadMessages = mock(async () => []);
  function Page(): ReactElement {
    subscribe();
    useEntity(key, loadMessages);
    return <div />;
  }
  const root = createRoot(document.createElement('div'));
  jest.useFakeTimers();
  try {
    await act(async () => root.render(<Page />));
    const stream = TestEventSource.instances.at(-1);
    if (!stream) throw new Error('Conversation stream was not opened');
    loadMessages.mockClear();
    await play(
      stream,
      () => loadMessages.mock.calls.length,
      ms => act(async () => void jest.advanceTimersByTime(ms))
    );
  } finally {
    jest.useRealTimers();
    await act(async () => root.unmount());
    invalidate(key);
  }
}

async function streamReply(
  stream: TestEventSource,
  advance: (ms: number) => Promise<void>
): Promise<void> {
  for (let i = 0; i < 40; i++) {
    stream.send({ type: 'text', content: 'word ' });
    if (i % 10 === 0) {
      stream.send({ type: 'tool_call', toolCallId: `t${i}`, name: 'Bash' });
      stream.send({ type: 'tool_result', toolCallId: `t${i}`, output: '' });
    }
    await advance(50);
  }
}

test('a chat reads messages when the server stored some, not for each piece of streamed text', async () => {
  await countMessageReads(
    'chat-reads',
    () => useConversationSSE('chat-reads'),
    async (stream, reads, advance) => {
      stream.lock(true);
      await streamReply(stream, advance);
      expect(reads()).toBe(0);

      // A save outside the turn's end: a periodic one, a notice, a workflow result.
      stream.send({ type: 'messages_stored' });
      await advance(150);
      expect(reads()).toBe(1);

      // The turn's end: the last save and the unlock arrive together, for one read.
      stream.send({ type: 'messages_stored' });
      await act(async () => stream.lock(false));
      expect(reads()).toBe(2);
      await advance(150);
      expect(reads()).toBe(2);
    }
  );
});

test("a run's page reads messages once the save that follows a node's end is done", async () => {
  await countMessageReads(
    'run-reads',
    () => useRunStreamSSE('run-reads', 'run-1'),
    async (stream, reads, advance) => {
      await streamReply(stream, advance);
      stream.send({ type: 'dag_node', runId: 'run-1', nodeId: 'build', status: 'completed' });
      await advance(150);
      expect(reads()).toBe(0);
      stream.send({ type: 'messages_stored' });
      await advance(150);
      expect(reads()).toBe(1);
    }
  );
});

test('the attention stream refetches on changes after its replay, and reopens on a bad cursor', async () => {
  const loadAttention = mock(async () => 'list');
  function Banner(): ReactElement {
    useAttentionStreamSSE();
    const { data } = useEntity(K.attention, loadAttention);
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
      stream.send({ type: 'attention', needs: 'answer', item: { kind: 'ask' } });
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
      stream.send({ type: 'attention', needs: 'answer', item: { kind: 'ask' } });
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
      reopened.send({ type: 'attention', needs: 'answer', item: { kind: 'ask' } });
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
      reopened.send({ type: 'attention', needs: 'answer', item: { kind: 'ask' } });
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
    invalidate(K.attention);
  }
});

test('a replayed item the loaded list does not hold refetches once at ready; a held one does not', async () => {
  const loadAttention = mock(async () => ({ refs: new Set(['ask:a']) }));
  function Banner(): ReactElement {
    useAttentionStreamSSE();
    const { data } = useEntity(K.attention, loadAttention);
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
    invalidate(K.attention);
  }
});

test("a loop's iteration refetches its run and reports it changed", async () => {
  const loadRun = mock(async () => 'run');
  const onRunChanged = mock((_runId: string) => undefined);
  function Page(): ReactElement {
    useDashboardSSE(onRunChanged);
    useEntity(K.run('looping'), loadRun);
    return <div />;
  }
  const root = createRoot(document.createElement('div'));
  try {
    await act(async () => root.render(<Page />));
    expect(loadRun).toHaveBeenCalledTimes(1);
    await act(async () =>
      TestEventSource.instances
        .at(-1)
        ?.send({ type: 'workflow_step', runId: 'looping', status: 'completed', iteration: 2 })
    );
    expect(onRunChanged.mock.calls).toEqual([['looping']]);
    expect(loadRun).toHaveBeenCalledTimes(2);
  } finally {
    await act(async () => root.unmount());
    invalidate(K.run('looping'));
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
  const ask = { ...entry('ask:a'), kind: 'ask', message: 'Go?', form: 'select', options: [] };
  const lost = {
    ...entry('lost-1'),
    kind: 'owner_lost',
    run: { id: 'lost-1', workflow: 'build' },
    observedStatus: 'running',
  };
  const paused = attentionRun({
    id: 'paused-1',
    workflow_name: 'plan',
    status: 'paused',
    started_at: '2026-12-01T00:00:00.000Z',
  });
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
    dashboard?.send({ type: 'workflow_step', runId: 'lost-1', iteration: 2 });
    await wait(0);
    expect(reads).toBe(before);
    dashboard?.send({ type: 'workflow_status', runId: 'lost-1' });
    await wait(0);
    expect(count()).toBe('2');
  } finally {
    globalThis.fetch = originalFetch;
    await act(async () => root.unmount());
    container.remove();
    invalidate(K.attention);
  }
});

test('the rail and the Needs you page share one attention request, for each cue that needs one', async () => {
  const requests: string[] = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = Object.assign(
    async (input: RequestInfo | URL) => {
      requests.push(String(input));
      return Response.json({ runs: [], items: [], answerRefusals: {}, lines: {} });
    },
    { preconnect: originalFetch.preconnect }
  );
  const onRunChanged = (): void => undefined;
  function Console(): ReactElement {
    useDashboardSSE(onRunChanged);
    useAttentionStreamSSE();
    return (
      <MemoryRouter>
        <NeedsYouLink />
        <NeedsYouPage />
      </MemoryRouter>
    );
  }
  const root = createRoot(document.createElement('div'));
  /** The requests `cue` causes, once the attention stream's 100 ms timer has fired. */
  const requestsAfter = async (cue: () => void | Promise<void>): Promise<string[]> => {
    requests.length = 0;
    await act(async () => {
      await cue();
      await new Promise(resolve => setTimeout(resolve, 120));
    });
    return [...requests];
  };
  const once = ['/api/runs/attention'];
  try {
    expect(await requestsAfter(() => root.render(<Console />))).toEqual(once);
    const [dashboard, attention] = TestEventSource.instances.slice(-2);
    expect(
      await requestsAfter(() => {
        attention?.send({ type: 'ready', cursor: 'c1' });
        attention?.send({ type: 'resolved', ref: 'ask:a' });
      })
    ).toEqual(once);
    expect(
      await requestsAfter(() => dashboard?.send({ type: 'dag_node', runId: 'run-1' }))
    ).toEqual([]);
    expect(
      await requestsAfter(() => dashboard?.send({ type: 'workflow_status', runId: 'run-1' }))
    ).toEqual(once);
  } finally {
    globalThis.fetch = originalFetch;
    await act(async () => root.unmount());
    invalidate(K.attention);
  }
});
