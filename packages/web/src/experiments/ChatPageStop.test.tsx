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
/** The message and file parts of each send the page made. */
const sends: { message: unknown; files: unknown[] }[] = [];
/** The project the server has recorded for every conversation. */
let recordedProject: string | null;
/** How the server answers a send. */
let answerSend: () => Promise<Response>;

/** A conversation as the server returns it. */
const conversation = (id: string, codebase_id: string | null): object => ({
  id: `db-${id}`,
  platform_conversation_id: id,
  title: id,
  last_activity_at: null,
  codebase_id,
});
/** The id in the address of a read of one conversation. */
const conversationRead = (pathname: string): string | undefined =>
  /^\/api\/conversations\/([^/]+)$/.exec(pathname)?.[1];

beforeEach(() => {
  storedMessages = [];
  recordedProject = 'project-1';
  answerSend = async () => Response.json({ accepted: true, status: 'started', turnId: 'turn-2' });
  requests.length = 0;
  cancelBodies.length = 0;
  sends.length = 0;
  set(K.project('project-1'), {
    id: 'project-1',
    name: 'demo',
    path: '/tmp/demo',
    defaultBranch: null,
    repositoryUrl: null,
    lastSyncedAt: null,
    kind: 'folder',
  });
  set(K.conversations('project-1'), [
    { id: CONV, title: 'Chat', lastActivityAt: null, projectId: 'project-1' },
  ]);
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
      if (url.endsWith(`/api/conversations/${CONV}/message`)) {
        const body = init?.body;
        sends.push(
          body instanceof FormData
            ? { message: body.get('message'), files: body.getAll('files') }
            : { message: JSON.parse(String(body)).message, files: [] }
        );
        return answerSend();
      }
      if (url.includes(`/api/conversations/${CONV}/messages`)) return Response.json(storedMessages);
      const { pathname, searchParams } = new URL(url, 'http://localhost');
      const read = conversationRead(pathname);
      if (read !== undefined) return Response.json(conversation(read, recordedProject));
      if (pathname === '/api/conversations') {
        const listed = searchParams.get('codebaseId') === recordedProject;
        return Response.json(listed ? [conversation(CONV, recordedProject)] : []);
      }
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
  invalidate('conversations');
  invalidate(K.messages(CONV));
  localStorage.clear();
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

function composer(): HTMLTextAreaElement {
  const textarea = container.querySelector('textarea');
  if (textarea === null) throw new Error('Missing composer');
  return textarea;
}

const chips = (): (string | null)[] =>
  [...container.querySelectorAll('[aria-label^="Remove "]')].map(b => b.getAttribute('aria-label'));

async function type(text: string): Promise<void> {
  const textarea = composer();
  const setValue = Object.getOwnPropertyDescriptor(dom.HTMLTextAreaElement.prototype, 'value')?.set;
  await act(async () => {
    setValue?.call(textarea, text);
    textarea.dispatchEvent(event('input'));
  });
}

async function attach(files: File[]): Promise<void> {
  const fileInput = container.querySelector<HTMLInputElement>('input[type="file"]');
  if (fileInput === null) throw new Error('Missing composer');
  Object.defineProperty(fileInput, 'files', { value: files });
  await act(async () => fileInput.dispatchEvent(event('change')));
}

async function clickSend(): Promise<void> {
  const button = [...container.querySelectorAll('button')].find(b => b.title === 'Send · Enter');
  await act(async () => button?.click());
}

async function send(text: string): Promise<void> {
  await type(text);
  await clickSend();
}

const picker = (): HTMLSelectElement | null => container.querySelector('select');

async function pickChat(id: string): Promise<void> {
  const select = picker();
  if (select === null) throw new Error('Missing picker');
  await act(async () => {
    select.value = id;
    select.dispatchEvent(event('change'));
  });
}

const routes = ['/console/chat', '/console/p/:projectId/chat'].map(path => ({
  path,
  element: <ChatPage />,
}));

async function openChat(address = '/console/p/project-1/chat'): Promise<void> {
  jest.useFakeTimers();
  router = createMemoryRouter(routes, { initialEntries: [address] });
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

const brief = new File(['the brief'], 'brief.txt', { type: 'text/plain' });
const notes = new File(['the notes'], 'notes.md', { type: 'text/markdown' });

/** What each send carried: a file part as its name and contents, anything else as it is. */
const carried = (): Promise<unknown[]> =>
  Promise.all(
    sends.map(async ({ message, files }) => ({
      message,
      files: await Promise.all(
        files.map(async f => (f instanceof File ? { name: f.name, contents: await f.text() } : f))
      ),
    }))
  );

test.each([
  ['with files', [brief, notes], ['the brief', 'the notes']],
  ['without a file', [], []],
])(
  'a refused send %s stays in the composer, to be sent again as it is',
  async (_, files, contents) => {
    const detail = `refused: ${'x'.repeat(300)} DETAIL-TAIL`;
    answerSend = async () => Response.json({ error: 'Send refused', detail }, { status: 400 });
    await openChat();
    if (files.length > 0) await attach(files);
    const attached = files.map(file => `Remove ${file.name}`);
    const typed = '  Read the brief\nand answer  ';
    await send(typed);

    expect(composer().value).toBe(typed);
    expect(chips()).toEqual(attached);
    const shown = container.textContent ?? '';
    expect(shown).toContain('Send refused');
    expect(shown).toContain('DETAIL-TAIL');
    expect(shown).not.toContain('{"error"');
    const request = {
      message: typed.trim(),
      files: files.map((file, i) => ({ name: file.name, contents: contents[i] })),
    };
    expect(await carried()).toEqual([request]);

    answerSend = async () => Response.json({ accepted: true, status: 'started', turnId: 'turn-2' });
    await clickSend();
    expect(await carried()).toEqual([request, request]);
    expect(composer().value).toBe('');
    expect(chips()).toEqual([]);
    expect(container.textContent).not.toContain('Send refused');
  }
);

test('the reason a send failed replaces the error of a Stop pressed during it', async () => {
  await openChat();
  const answer = Promise.withResolvers<Response>();
  answerSend = () => answer.promise;
  await send('The long brief');
  await act(async () => stopButton()?.click());
  expect(container.textContent).toContain('Stop failed');
  await act(async () => answer.resolve(Response.json({ error: 'Send refused' }, { status: 400 })));
  expect(container.textContent).toContain('Send refused');
});

test('a failed message comes back above what was typed during the send', async () => {
  await openChat();
  const answer = Promise.withResolvers<Response>();
  answerSend = () => answer.promise;
  await send('The long brief');
  await type('One more thing');
  await act(async () => answer.reject(new Error('Connection lost')));
  expect(composer().value).toBe('The long brief\n\nOne more thing');
});

test('a send that fails after a switch comes back in its own chat only', async () => {
  const chats = [CONV, 'web-2-def'].map(id => ({
    id,
    title: id,
    lastActivityAt: null,
    projectId: 'project-1',
  }));
  set(K.conversations('project-1'), chats);
  await openChat();
  const answer = Promise.withResolvers<Response>();
  answerSend = () => answer.promise;
  await send('For the first chat');
  await pickChat('web-2-def');
  await act(async () => answer.reject(new Error('Connection lost')));
  expect(composer().value).toBe('');
  expect(container.textContent).not.toContain('Connection lost');

  await pickChat(CONV);
  expect(composer().value).toBe('For the first chat');
  expect(container.textContent).toContain('Connection lost');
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
  // Newest first: another tab's chat is newer than the one this browser writes in.
  const listed = [conversation('web-other-tab', null)];
  const created: unknown[] = [];
  const lists: URLSearchParams[] = [];
  globalThis.fetch = Object.assign(
    async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input), 'http://localhost');
      const read = conversationRead(url.pathname);
      if (read !== undefined)
        return Response.json(conversation(read, read === CONV ? 'project-1' : null));
      if (url.pathname !== '/api/conversations') return Response.json([]);
      if (init?.method === 'POST') {
        created.push(JSON.parse(String(init.body)));
        listed.push(conversation('web-mine', null));
        return Response.json({ conversationId: 'web-mine', id: 'db-web-mine', turnId: 'turn-1' });
      }
      lists.push(url.searchParams);
      return Response.json(listed);
    },
    { preconnect: originalFetch.preconnect }
  );
  const load = async (): Promise<void> => {
    invalidate(K.conversations(ALL_SCOPE));
    router = createMemoryRouter(routes, { initialEntries: ['/console/chat'] });
    root = createRoot(container);
    await act(async () => root?.render(<RouterProvider router={router} />));
  };
  await load();
  expect(picker()?.value).toBe('web-other-tab');

  await pickChat('');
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

const ADDRESS = {
  none: '/console/chat',
  'project-1': '/console/p/project-1/chat',
  'project-2': '/console/p/project-2/chat',
};
type Place = keyof typeof ADDRESS;
const projectAt = (place: Place): string | null => (place === 'none' ? null : place);

test.each<[Place, Place]>([
  ['none', 'project-1'],
  ['project-1', 'project-2'],
  ['project-1', 'none'],
  ['project-1', 'project-1'],
])(
  'when the turn ends, the page of a chat of %s whose project is now %s shows it there',
  async (from, to) => {
    const listed = (id: string, place: Place): object[] => [
      { id, title: id, lastActivityAt: null, projectId: projectAt(place) },
    ];
    // The list kept for the place the chat moves to was read before the move.
    set(K.conversations(projectAt(to) ?? ALL_SCOPE), listed('web-other', to));
    set(K.conversations(projectAt(from) ?? ALL_SCOPE), listed(CONV, from));
    recordedProject = projectAt(from);
    await openChat(ADDRESS[from]);

    await send('/some-command');
    await type('And then');
    recordedProject = projectAt(to);
    await act(async () => FakeEventSource.last?.emit({ type: 'conversation_lock', locked: false }));
    expect(router.state.location.pathname).toBe(ADDRESS[to]);
    expect(picker()?.value).toBe(CONV);
    expect(composer().value).toBe('And then');

    if (from === to) return;
    // Only the move keeps the page: going back by hand starts over, without the chat.
    await act(async () => router.navigate(ADDRESS[from]));
    expect(picker()).toBeNull();
    expect(composer().value).toBe('');
  }
);
