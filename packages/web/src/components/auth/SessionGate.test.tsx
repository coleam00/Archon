import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, mock, test } from 'bun:test';
import { Window } from 'happy-dom';
import { act, createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter, Route, Routes } from 'react-router';
import { invalidate, set } from '@/experiments/console/store/cache';
import { AUTH_STATUS_KEY } from '@/lib/auth-status';
import type { components } from '@/lib/api.generated';

let session: { user: { id: string } } | null = null;
mock.module('@/lib/auth-client', () => ({
  useSession: (): { data: typeof session; isPending: boolean } => ({
    data: session,
    isPending: false,
  }),
  signIn: {},
  signUp: {},
}));
const sessionGateComponent = (await import('./SessionGate')).SessionGate;
const loginPageComponent = (await import('@/routes/LoginPage')).LoginPage;

const gate = createElement(sessionGateComponent, null, <p>Protected console</p>);

afterEach(() => {
  invalidate(AUTH_STATUS_KEY);
  session = null;
});

function renderGate(status: components['schemas']['AuthStatusResponse']): string {
  set(AUTH_STATUS_KEY, status);
  return renderToStaticMarkup(<MemoryRouter>{gate}</MemoryRouter>);
}

describe('Console authentication boundary', () => {
  test('solo installs render the console without a session', () => {
    expect(renderGate({ enabled: false, signup: 'disabled' })).toContain('Protected console');
  });
  test('enabled auth requires a session', () => {
    expect(renderGate({ enabled: true, signup: 'disabled' })).not.toContain('Protected console');
    session = { user: { id: 'operator' } };
    expect(renderGate({ enabled: true, signup: 'disabled' })).toContain('Protected console');
  });
});

describe('while auth status is unknown', () => {
  const dom = new Window({ url: 'http://localhost' });
  const globals = { window: dom, document: dom.document, IS_REACT_ACT_ENVIRONMENT: true };
  const saved = new Map(
    Object.keys(globals).map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)])
  );
  const originalFetch = globalThis.fetch;
  // One entry per status request, held until the test answers it.
  const requests: ((response: Response) => void)[] = [];
  let container: ReturnType<typeof dom.document.createElement>;
  let unmount: () => Promise<void>;

  beforeAll(() => {
    for (const [key, value] of Object.entries(globals)) {
      Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
    }
    globalThis.fetch = Object.assign(
      () => new Promise<Response>(resolve => requests.push(resolve)),
      { preconnect: originalFetch.preconnect }
    );
  });

  afterAll(() => {
    globalThis.fetch = originalFetch;
    for (const [key, descriptor] of saved) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else Reflect.deleteProperty(globalThis, key);
    }
  });

  beforeEach(() => {
    requests.length = 0;
  });

  afterEach(async () => {
    await unmount();
  });

  async function visit(path: string): Promise<void> {
    const { createRoot } = await import('react-dom/client');
    container = dom.document.createElement('div');
    const root = createRoot(container as unknown as HTMLElement);
    unmount = async () => {
      await act(async () => root.unmount());
    };
    await act(async () => {
      root.render(
        <MemoryRouter initialEntries={[path]}>
          <Routes>
            <Route path="/login" element={createElement(loginPageComponent)} />
            <Route path="/console" element={gate} />
          </Routes>
        </MemoryRouter>
      );
    });
  }

  async function answer(request: number, response: Response): Promise<void> {
    await act(async () => {
      requests[request]?.(response);
    });
  }

  const unavailable = (): Response => new Response('unavailable', { status: 503 });
  const authOff = (): Response => Response.json({ enabled: false, signup: 'disabled' });
  const retryButton = () =>
    container.querySelector('[role="alert"]')?.querySelector('button') ?? null;

  test('a pending check shows no protected content', async () => {
    await visit('/console');
    expect(requests).toHaveLength(1);
    expect(container.textContent).not.toContain('Protected console');

    await answer(0, authOff());
    expect(container.textContent).toContain('Protected console');
  });

  test('a failed check waits for the operator to retry, then loads the console', async () => {
    await visit('/console');
    await answer(0, unavailable());
    expect(requests).toHaveLength(1);
    expect(retryButton()).not.toBeNull();
    expect(container.textContent).not.toContain('Protected console');

    await act(async () => retryButton()?.click());
    expect(requests).toHaveLength(2);
    await answer(1, authOff());
    expect(container.textContent).toContain('Protected console');
  });

  test('a second click during a retry starts no request, so a success sticks', async () => {
    const clickTwice = async (): Promise<void> => {
      await act(async () => retryButton()?.click());
      await act(async () => retryButton()?.click());
    };
    await visit('/console');
    await answer(0, unavailable());
    await clickTwice();
    await answer(1, unavailable());
    expect(requests).toHaveLength(2);

    // The failed retry can itself be retried.
    await clickTwice();
    await answer(2, authOff());
    expect(requests).toHaveLength(3);
    expect(container.textContent).toContain('Protected console');
  });

  test('a failed check on the login page offers retry, not the sign-in form', async () => {
    await visit('/login');
    await answer(0, unavailable());
    expect(container.querySelectorAll('form').length).toBe(0);
    expect(retryButton()).not.toBeNull();

    await act(async () => retryButton()?.click());
    await answer(1, authOff());
    expect(container.textContent).toContain('Protected console');
  });
});
