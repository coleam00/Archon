import { afterAll, afterEach, beforeEach, expect, jest, test } from 'bun:test';
import { Window } from 'happy-dom';
import { act } from 'react';
import { createMemoryRouter, RouterProvider } from 'react-router';
import { invalidate, set } from './console/store/cache';
import { K } from './console/store/keys';
import { toMessage } from './console/primitives/message';
import type { RouteSuggestion } from './console/skills/projects';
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
const routeSuggestion = {
  kind: 'route',
  label: 'draft release notes',
  workflowName: 'release-notes',
  cases: [1, 2, 3].map(n => ({
    missId: `miss-${n}`,
    runId: `run-${n}`,
    conversationId: `db-${n}`,
  })),
} satisfies RouteSuggestion;
let currentSuggestion: RouteSuggestion | null = null;
let dismissFails = false;
let heldSuggestionRead: Promise<Response> | undefined;
const dismissBodies: unknown[] = [];

beforeEach(() => {
  requests.length = 0;
  cancelBodies.length = 0;
  dismissBodies.length = 0;
  currentSuggestion = null;
  heldSuggestionRead = undefined;
  dismissFails = false;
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
    { id: CONV, title: 'Chat', platformType: 'web', lastActivityAt: null },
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
      if (url.endsWith('/route-suggestion')) {
        return heldSuggestionRead ?? Response.json({ suggestion: currentSuggestion });
      }
      if (url.startsWith('/api/workflows?cwd=')) {
        return Response.json({
          workflows: [
            {
              source: 'project',
              workflow: {
                name: 'collect',
                inputs: { repo: { required: true, default: 'private-repo' } },
              },
            },
            {
              source: 'project',
              workflow: { name: 'draft', inputs: { format: {} }, returns: 'release-notes' },
            },
          ],
        });
      }
      if (url.endsWith('/route-suggestion/dismiss')) {
        dismissBodies.push(JSON.parse(String(init?.body)));
        if (dismissFails) return Response.json({ error: 'Please retry' }, { status: 503 });
        currentSuggestion = null;
        return Response.json({ dismissed: true });
      }
      if (url.endsWith(`/api/conversations/${CONV}/cancel`)) {
        cancelBodies.push(JSON.parse(String(init?.body)));
        return Response.json({ cancelled: true });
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
  invalidate(K.routeSuggestion('project-1'));
  invalidate(K.project('project-1'));
  invalidate(K.workflows('/tmp/demo'));
  invalidate(K.conversations('project-1'));
  invalidate(K.messages(CONV));
  invalidate(K.messages('web-case'));
  dom.localStorage.clear();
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

async function openChat(): Promise<void> {
  jest.useFakeTimers();
  router = createMemoryRouter(
    [
      { path: '/console/p/:projectId/chat', element: <ChatPage /> },
      { path: '/console', element: null },
    ],
    {
      initialEntries: ['/console/p/project-1/chat'],
    }
  );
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

test('project chat previews a routing change and dismisses only the evidence reviewed', async () => {
  currentSuggestion = routeSuggestion;
  set(K.conversations('project-1'), [
    { id: CONV, databaseId: 'db-1', title: 'Today', platformType: 'web', lastActivityAt: null },
    {
      id: 'web-case',
      databaseId: 'db-2',
      title: 'Release notes',
      platformType: 'web',
      lastActivityAt: null,
    },
    {
      id: 'slack-case',
      databaseId: 'db-3',
      title: null,
      platformType: 'slack',
      lastActivityAt: null,
    },
  ]);
  await openChat();
  const card = container.querySelector('aside[aria-label="Routing suggestion"]');
  if (!card) throw new Error('Routing suggestion was not rendered');
  expect(card.textContent).toContain('draft release notes');
  const [evidence, preview] = card.querySelectorAll('details');
  expect(evidence?.open).toBe(false);
  expect(preview?.open).toBe(false);
  evidence?.querySelector('summary')?.click();
  preview?.querySelector('summary')?.click();
  expect(evidence?.open).toBe(true);
  expect(preview?.open).toBe(true);
  expect([...card.querySelectorAll('a')].map(a => a.getAttribute('href'))).toEqual(
    ['run-1', 'run-2', 'run-3'].map(id => `/console/p/project-1/r/${id}`)
  );
  expect(card.querySelector('blockquote')?.textContent).toContain('“draft release notes”');
  const chats = card.querySelectorAll<HTMLButtonElement>('button[aria-label^="Open chat"]');
  expect(chats.length).toBe(1);
  expect(chats[0]?.getAttribute('aria-label')).toBe('Open chat for case 2');
  await act(async () => chats[0]?.click());
  expect(
    container.querySelector<HTMLSelectElement>('select[aria-label="Conversation"]')?.value
  ).toBe('web-case');
  expect(FakeEventSource.last?.url).toContain('/api/stream/web-case');
  expect(requests.filter(r => r.startsWith('POST'))).toEqual([]);

  const dismiss = [...card.querySelectorAll('button')].find(
    button => button.textContent === 'Dismiss'
  );

  dismissFails = true;
  await act(async () => dismiss?.click());
  expect(card.querySelector('[role=alert]')?.textContent).toContain('Please retry');
  dismissFails = false;
  await act(async () => dismiss?.click());
  expect(dismissBodies).toEqual([routeSuggestion, routeSuggestion]);
  expect(container.querySelector('aside[aria-label="Routing suggestion"]')).toBeNull();

  await act(async () => router.navigate('/console'));
  currentSuggestion = {
    ...routeSuggestion,
    cases: [...routeSuggestion.cases, { missId: 'miss-4', runId: 'run-4', conversationId: CONV }],
  };
  await act(async () => router.navigate('/console/p/project-1/chat'));
  expect(container.querySelector('aside[aria-label="Routing suggestion"]')?.textContent).toContain(
    'Review 4 cases'
  );
});

test('an agent brief links ordered runs and distinguishes declared inputs from observed results', async () => {
  const agent = {
    kind: 'agent',
    label: 'draft release notes',
    workflowNames: ['collect', 'draft'],
    cases: [1, 2, 3].map(n => ({
      missId: `miss-${n}`,
      conversationId: `db-${n}`,
      runIds: [`collect-${n}`, `draft-${n}`],
    })),
  } satisfies RouteSuggestion;
  currentSuggestion = agent;
  await openChat();
  const card = container.querySelector('aside[aria-label="Routing suggestion"]');
  if (!card) throw new Error('No agent suggestion');
  const orderedRuns = [...card.querySelectorAll('ol[aria-label^="Runs for case"]')];
  expect(
    orderedRuns.map(group => [...group.querySelectorAll('a')].map(a => a.getAttribute('href')))
  ).toEqual(agent.cases.map(c => c.runIds.map(id => `/console/p/project-1/r/${id}`)));
  expect(card.textContent).toContain('approval in the final run');
  expect(card.textContent).not.toContain('Preview edit');
  const brief = [...card.querySelectorAll('summary')].find(
    el => el.textContent === 'Preview agent brief'
  );
  expect(requests.some(r => r.includes('/api/workflows?'))).toBe(false);
  await act(async () => {
    brief?.click();
    jest.runOnlyPendingTimers();
  });
  const field = (label: string): string | null | undefined =>
    [...card.querySelectorAll('dt')].find(el => el.textContent === label)?.nextElementSibling
      ?.textContent;
  expect(field('Job')).toBe(agent.label);
  expect(field('Current workflow inputs')).toContain('collect · repo');
  expect(field('Current workflow inputs')).toContain('draft · format');
  expect(card.textContent).not.toContain('private-repo');
  expect(field('Steps')).toBe('collectdraft');
  expect(field('Permissions to review')).toContain('write access');
  expect(field('Proposed output')).toContain('release-notes, the declared result node of draft');
  expect(card.querySelector('a[href*="/console/builder"]')?.getAttribute('href')).toBe(
    '/console/builder?project=project-1'
  );
  expect(requests.filter(r => r.startsWith('POST'))).toEqual([]);

  const dismiss = [...card.querySelectorAll('button')].find(
    button => button.textContent === 'Dismiss'
  );
  await act(async () => dismiss?.click());
  expect(dismissBodies).toEqual([agent]);
});

test('a read begun before dismissal cannot bring back the same evidence', async () => {
  set(K.routeSuggestion('project-1'), routeSuggestion);
  const stale = Promise.withResolvers<Response>();
  heldSuggestionRead = stale.promise;
  await openChat();
  const dismiss = [...container.querySelectorAll('button')].find(b => b.textContent === 'Dismiss');
  expect(dismiss).toBeDefined();
  await act(async () => dismiss?.click());
  await act(async () => stale.resolve(Response.json({ suggestion: routeSuggestion })));
  expect(container.querySelector('aside[aria-label="Routing suggestion"]')).toBeNull();
});
