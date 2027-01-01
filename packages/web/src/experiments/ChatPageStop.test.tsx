import { afterAll, afterEach, beforeEach, expect, jest, test } from 'bun:test';
import { Window } from 'happy-dom';
import { act } from 'react';
import { createMemoryRouter, RouterProvider } from 'react-router';
import { invalidate, set } from './console/store/cache';
import { ALL_SCOPE, K } from './console/store/keys';
import { toMessage } from './console/primitives/message';
import { ChatPage } from './console/routes/ChatPage';

const dom = new Window({ url: 'http://localhost' });

/** The one conversation stream the page opens; the test plays the server's events into it. */
class FakeEventSource {
  static last: FakeEventSource | undefined;
  static readonly CLOSED = 2;
  readyState = 1;
  onmessage: ((e: { data: string }) => void) | null = null;
  onerror: (() => void) | null = null;
  constructor(readonly url: string) {
    FakeEventSource.last = this;
  }
  close(): void {
    this.readyState = FakeEventSource.CLOSED;
  }
  emit(event: object): void {
    this.onmessage?.({ data: JSON.stringify(event) });
  }
  /** The browser gave up on the stream: no reconnect follows. */
  closeForGood(): void {
    this.readyState = FakeEventSource.CLOSED;
    this.onerror?.();
  }
}

const globals = {
  window: dom,
  document: dom.document,
  localStorage: dom.localStorage,
  ResizeObserver: dom.ResizeObserver,
  requestAnimationFrame: dom.requestAnimationFrame.bind(dom),
  EventSource: FakeEventSource,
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
let router: ReturnType<typeof createMemoryRouter>;
const container = document.createElement('div');
const originalFetch = globalThis.fetch;
const CONV = 'web-1-abc';
const requests: string[] = [];
const cancelBodies: unknown[] = [];
/** What a read of the conversation's messages returns. */
let storedMessages: object[] = [];
/** How the server answers a send. */
let answerSend: () => Promise<Response>;

beforeEach(() => {
  storedMessages = [];
  answerSend = async () => Response.json({ accepted: true, status: 'started', turnId: 'turn-2' });
  requests.length = 0;
  cancelBodies.length = 0;
  set(K.project('project-1'), {
    id: 'project-1',
    name: 'demo',
    path: '/tmp/demo',
    defaultBranch: null,
    repositoryUrl: null,
    lastSyncedAt: null,
    kind: 'folder',
  });
  set(K.conversations('project-1'), [{ id: CONV, title: 'Chat', lastActivityAt: null }]);
  // A reply that has started: the trailing message is the agent's, so only the
  // server's lock says the turn is still running.
  set(
    K.messages(CONV),
    [
      { id: 'm1', role: 'user' as const, content: 'Run the long job' },
      { id: 'm2', role: 'assistant' as const, content: 'Starting the job.' },
    ].map(m =>
      toMessage({
        ...m,
        metadata: '{}',
        created_at: '2026-11-23T10:00:00.000Z',
      })
    )
  );
  globalThis.fetch = Object.assign(
    async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      requests.push(`${init?.method ?? 'GET'} ${url}`);
      if (url.endsWith(`/api/conversations/${CONV}/cancel`)) {
        cancelBodies.push(JSON.parse(String(init?.body)));
        return Response.json({ cancelled: true });
      }
      if (url.endsWith(`/api/conversations/${CONV}/message`)) return answerSend();
      if (url.includes(`/api/conversations/${CONV}/messages`)) return Response.json(storedMessages);
      return Response.json([]);
    },
    { preconnect: originalFetch.preconnect }
  );
  document.body.append(container);
});

afterEach(async () => {
  jest.useRealTimers();
  await act(async () => root?.unmount());
  root = undefined;
  router.dispose();
  container.remove();
  invalidate(K.project('project-1'));
  invalidate(K.conversations('project-1'));
  invalidate(K.messages(CONV));
  globalThis.fetch = originalFetch;
});

afterAll(async () => {
  await dom.happyDOM.close();
  for (const [key, descriptor] of descriptors) {
    if (descriptor) Object.defineProperty(globalThis, key, descriptor);
    else Reflect.deleteProperty(globalThis, key);
  }
});

function stopButton(): HTMLButtonElement | undefined {
  return [...container.querySelectorAll('button')].find(
    b => b.getAttribute('aria-label') === 'Stop response'
  );
}

// happy-dom's Event is the runtime class here; the DOM lib types name the browser's.
const event = (type: string): Event => new dom.Event(type, { bubbles: true }) as unknown as Event;

async function send(text: string): Promise<void> {
  const textarea = container.querySelector('textarea');
  if (textarea === null) throw new Error('Missing composer');
  const setValue = Object.getOwnPropertyDescriptor(dom.HTMLTextAreaElement.prototype, 'value')?.set;
  await act(async () => {
    setValue?.call(textarea, text);
    textarea.dispatchEvent(event('input'));
  });
  const button = [...container.querySelectorAll('button')].find(b => b.title === 'Send · Enter');
  await act(async () => button?.click());
}

async function openChat(): Promise<void> {
  jest.useFakeTimers();
  router = createMemoryRouter([{ path: '/console/p/:projectId/chat', element: <ChatPage /> }], {
    initialEntries: ['/console/p/project-1/chat'],
  });
  root = createRoot(container);
  await act(async () => root?.render(<RouterProvider router={router} />));
  expect(FakeEventSource.last?.url).toContain(`/api/stream/${CONV}`);
}

test('Stop stays while the server holds the turn, stops the turn the lock named, and goes when the turn ends', async () => {
  await openChat();

  await act(async () =>
    FakeEventSource.last?.emit({ type: 'conversation_lock', locked: true, turnId: 'turn-1' })
  );
  expect(stopButton()).toBeDefined();

  // A long tool call: no new message for longer than the settle window and the
  // five-minute cap that guards a turn nobody reports on.
  await act(async () => jest.advanceTimersByTime(310_000));
  expect(stopButton()).toBeDefined();

  await act(async () => stopButton()?.click());
  expect(requests).toContain(`POST /api/conversations/${CONV}/cancel`);
  expect(cancelBodies).toEqual([{ turnId: 'turn-1' }]);

  await act(async () => FakeEventSource.last?.emit({ type: 'conversation_lock', locked: false }));
  expect(stopButton()).toBeUndefined();
});

test('a stream that closes for good no longer holds the composer busy', async () => {
  await openChat();
  await act(async () => FakeEventSource.last?.emit({ type: 'conversation_lock', locked: true }));
  expect(stopButton()).toBeDefined();

  await act(async () => FakeEventSource.last?.closeForGood());
  await act(async () => jest.advanceTimersByTime(310_000));
  expect(stopButton()).toBeUndefined();
});

test('a refused send with an attachment shows the server message and its whole detail', async () => {
  const detail = `brief.txt is ${'x'.repeat(300)} DETAIL-TAIL`;
  globalThis.fetch = Object.assign(
    async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      // Refuse only the multipart send, so the banner proves the attachment went out.
      if (url.endsWith(`/api/conversations/${CONV}/message`) && init?.body instanceof FormData)
        return Response.json({ error: 'Attachment refused', detail }, { status: 400 });
      return Response.json([]);
    },
    { preconnect: originalFetch.preconnect }
  );
  await openChat();

  const fileInput = container.querySelector<HTMLInputElement>('input[type="file"]');
  if (fileInput === null) throw new Error('Missing composer');
  Object.defineProperty(fileInput, 'files', {
    value: [new File(['brief'], 'brief.txt', { type: 'text/plain' })],
  });
  await act(async () => fileInput.dispatchEvent(event('change')));
  await send('Read the brief');

  const shown = container.textContent ?? '';
  expect(shown).toContain('Attachment refused');
  expect(shown).toContain('DETAIL-TAIL');
  expect(shown).not.toContain('{"error"');
});

const WARNING = 'Assistant response could not be saved to history';

/** The stored history ends in this message; one of the operator's has its reply pending, or lost. */
function endIn(id: string, role: 'user' | 'assistant', content: string): void {
  const created_at = '2026-11-23T10:01:00.000Z';
  storedMessages = [{ id, role, content, metadata: '{}', created_at }];
}

function endInOperatorMessage(): void {
  endIn('m3', 'user', 'Did it work?');
  invalidate(K.messages(CONV));
}

async function loseReply(): Promise<void> {
  const stream = FakeEventSource.last;
  await act(async () => stream?.emit({ type: 'conversation_lock', locked: true, turnId: 't1' }));
  // A save can fail in the middle of a turn, so the warning alone ends nothing.
  await act(async () => stream?.emit({ type: 'warning', message: WARNING }));
  expect(container.textContent).toContain(WARNING);
  expect(stopButton()).toBeDefined();
  await act(async () => stream?.emit({ type: 'conversation_lock', locked: false }));
}

test('a reply that could not be saved is reported, and the composer is free once the turn ends', async () => {
  endInOperatorMessage();
  await openChat();
  await loseReply();
  expect(container.textContent).toContain('Did it work?');
  await act(async () => jest.advanceTimersByTime(10_000));
  expect(container.textContent).toContain(WARNING);
  expect(stopButton()).toBeUndefined();

  await send('Again please');
  expect(container.textContent).not.toContain(WARNING);
  expect(stopButton()).toBeDefined();
});

test('a slow send waits for its own reply, whatever the server said about the turn before it', async () => {
  await openChat();
  endIn('m3', 'assistant', 'The job is done.');
  await act(async () => FakeEventSource.last?.emit({ type: 'conversation_lock', locked: false }));
  const accepted = Promise.withResolvers<Response>();
  answerSend = () => accepted.promise;
  await send('Thanks, and now?');
  // The last reply settles while the send is still on its way.
  await act(async () => jest.advanceTimersByTime(7_000));

  endIn('m4', 'user', 'Thanks, and now?');
  await act(async () =>
    accepted.resolve(Response.json({ accepted: true, status: 'started', turnId: 'turn-2' }))
  );
  expect(container.textContent).toContain('Thanks, and now?');
  expect(stopButton()).toBeDefined();
});

test('a refused send after a lost reply leaves the composer free', async () => {
  endInOperatorMessage();
  await openChat();
  await loseReply();
  answerSend = async () => Response.json({ error: 'Send refused' }, { status: 400 });
  await send('Again please');
  expect(container.textContent).toContain('Send refused');
  await act(async () => FakeEventSource.last?.emit({ type: 'messages_stored' }));
  await act(async () => jest.advanceTimersByTime(10_000));
  expect(stopButton()).toBeUndefined();
});

test('with no word from the server, a trailing operator message means a reply is pending', async () => {
  endInOperatorMessage();
  await openChat();
  await act(async () => FakeEventSource.last?.closeForGood());
  expect(stopButton()).toBeDefined();
  requests.length = 0;
  await act(async () => jest.advanceTimersByTime(3_000));
  expect(requests.filter(r => r.includes('/messages'))).toHaveLength(1);
});

test('the chat of no project is there again after a reload, and not in a project', async () => {
  const conversation = (id: string): object => ({
    id: `db-${id}`,
    platform_conversation_id: id,
    title: id,
    last_activity_at: null,
  });
  // Newest first: another tab's chat is newer than the one this browser writes in.
  const listed = [conversation('web-other-tab')];
  const created: unknown[] = [];
  const lists: URLSearchParams[] = [];
  globalThis.fetch = Object.assign(
    async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input), 'http://localhost');
      if (url.pathname !== '/api/conversations') return Response.json([]);
      if (init?.method === 'POST') {
        created.push(JSON.parse(String(init.body)));
        listed.push(conversation('web-mine'));
        return Response.json({ conversationId: 'web-mine', id: 'db-web-mine', turnId: 'turn-1' });
      }
      lists.push(url.searchParams);
      return Response.json(listed);
    },
    { preconnect: originalFetch.preconnect }
  );
  const picker = (): HTMLSelectElement | null => container.querySelector('select');
  const routes = ['/console/chat', '/console/p/:projectId/chat'].map(path => ({
    path,
    element: <ChatPage />,
  }));
  const load = async (): Promise<void> => {
    invalidate(K.conversations(ALL_SCOPE));
    router = createMemoryRouter(routes, { initialEntries: ['/console/chat'] });
    root = createRoot(container);
    await act(async () => root?.render(<RouterProvider router={router} />));
  };
  await load();
  expect(picker()?.value).toBe('web-other-tab');

  await act(async () => {
    const select = picker();
    if (select === null) throw new Error('Missing picker');
    select.value = '';
    select.dispatchEvent(event('change'));
  });
  await send('What is running?');
  expect(created).toEqual([{ message: 'What is running?' }]);

  await act(async () => root?.unmount());
  router.dispose();
  await load();
  expect(picker()?.value).toBe('web-mine');
  expect(lists.every(query => query.get('withoutProject') === 'true')).toBe(true);

  await act(async () => router.navigate('/console/p/project-1/chat'));
  expect(picker()?.value).toBe(CONV);
});
