import { afterAll, afterEach, describe, expect, mock, test } from 'bun:test';
import { Window } from 'happy-dom';
import { act, createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router';
import { invalidate, set } from '@/experiments/console/store/cache';
import { AUTH_STATUS_KEY } from '@/lib/auth-status';
import type { components } from '@/lib/api.generated';

let session: { user: { id: string } } | null = null;
mock.module('@/lib/auth-client', () => ({
  useSession: (): { data: typeof session; isPending: boolean } => ({
    data: session,
    isPending: false,
  }),
}));
const sessionGateComponent = (await import('./SessionGate')).SessionGate;

const gate = (
  <MemoryRouter>{createElement(sessionGateComponent, null, <p>Protected console</p>)}</MemoryRouter>
);

afterEach(() => {
  invalidate(AUTH_STATUS_KEY);
  session = null;
});

function renderGate(status: components['schemas']['AuthStatusResponse']): string {
  set(AUTH_STATUS_KEY, status);
  return renderToStaticMarkup(gate);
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

describe('a failed auth-status check', () => {
  const dom = new Window({ url: 'http://localhost' });
  const globals = { window: dom, document: dom.document, IS_REACT_ACT_ENVIRONMENT: true };
  const saved = new Map(
    Object.keys(globals).map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)])
  );
  const originalFetch = globalThis.fetch;

  afterAll(() => {
    globalThis.fetch = originalFetch;
    for (const [key, descriptor] of saved) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else Reflect.deleteProperty(globalThis, key);
    }
  });

  test('offers retry without protected content, and Try again loads the console', async () => {
    for (const [key, value] of Object.entries(globals)) {
      Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
    }
    let serverUp = false;
    globalThis.fetch = Object.assign(
      async (): Promise<Response> =>
        serverUp
          ? Response.json({ enabled: false, signup: 'disabled' })
          : new Response('unavailable', { status: 503 }),
      { preconnect: originalFetch.preconnect }
    );
    const { createRoot } = await import('react-dom/client');
    const container = dom.document.createElement('div');
    const root = createRoot(container as unknown as HTMLElement);
    const settle = (): Promise<void> =>
      act(() => new Promise<void>(resolve => setTimeout(resolve, 10)));

    await act(async () => {
      root.render(gate);
    });
    await settle();
    expect(container.textContent).toContain('Could not check authentication');
    expect(container.textContent).not.toContain('Protected console');

    serverUp = true;
    const retry = [...container.querySelectorAll('button')].find(
      button => button.textContent === 'Try again'
    );
    await act(async () => {
      retry?.click();
    });
    await settle();
    expect(container.textContent).toContain('Protected console');
    await act(async () => {
      root.unmount();
    });
  });
});
