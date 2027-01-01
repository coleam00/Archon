/**
 * The console's navigation as mounted: each link the rail offers opens a page of its own, and
 * a path the console does not serve lands on the overview. A rail link whose route is gone
 * would fall through to the overview instead, so the first test fails on it.
 */
import { afterEach, expect, test } from 'bun:test';
import { act } from 'react';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router';
import { installDom, type Mounted } from './factory/test-dom.test-helpers';
import type { Project } from './primitives/project';
import { set } from './store/cache';
import { K } from './store/keys';

const { mount, settle } = await installDom();
// The chat page follows its scroll box with one.
globalThis.ResizeObserver ??= class {
  observe(): void {}
  unobserve(): void {}
  disconnect(): void {}
};
// Loaded after the window exists: react-dom reads it when it loads.
const { ConsoleApp } = await import('./ConsoleApp');

let pathname = '';
function LocationProbe(): null {
  pathname = useLocation().pathname;
  return null;
}

let mounted: Mounted | undefined;
afterEach(async () => {
  await mounted?.unmount();
  mounted = undefined;
});

async function open(url: string): Promise<HTMLElement> {
  set(K.projects, []);
  mounted = await mount(
    <MemoryRouter initialEntries={[url]}>
      <LocationProbe />
      <Routes>
        <Route path="/console/*" element={<ConsoleApp />} />
      </Routes>
    </MemoryRouter>
  );
  await settle();
  return mounted.container;
}

test('every console link in the rail opens its own page', async () => {
  const root = await open('/console');
  const targets = [...root.querySelectorAll<HTMLAnchorElement>('#project-navigation a')]
    .map(link => link.getAttribute('href') ?? '')
    .filter(href => href.startsWith('/console/'));
  expect(targets).toContain('/console/metrics');

  for (const href of new Set(targets)) {
    const link = root.querySelector<HTMLAnchorElement>(`#project-navigation a[href="${href}"]`);
    await act(async () => link?.click());
    await settle();
    expect(pathname).toBe(href);
  }
});

test('what a removal kept is named after the project is gone from the list, until dismissed', async () => {
  const root = await open('/console/p/p1');
  const project = {
    id: 'p1',
    name: 'acme/web',
    path: '/work/web',
    defaultBranch: null,
    repositoryUrl: null,
    lastSyncedAt: null,
    kind: 'repo',
    itemPacks: [],
    duplicateOf: null,
    problem: null,
  } satisfies Project;
  await act(async () => {
    set(K.projects, [project]);
  });
  const fetched = globalThis.fetch;
  const confirmed = window.confirm;
  globalThis.fetch = Object.assign(
    async (input: RequestInfo | URL) =>
      String(input) === '/api/project/remove'
        ? Response.json({
            removed: { id: 'p1', name: 'acme/web' },
            keptStorage: '/home/workspaces/acme/web',
            keptWorktrees: { reason: 'Check them.', paths: ['/worktrees/one', '/worktrees/two'] },
          })
        : Response.json([]),
    { preconnect: fetched.preconnect }
  );
  window.confirm = () => true;
  const click = (selector: string, text?: string) =>
    act(async () => {
      [...root.querySelectorAll<HTMLElement>(selector)]
        .find(element => text === undefined || element.textContent === text)
        ?.click();
    });
  try {
    await click('[aria-label="More actions"]');
    await click('[role="menuitem"]', 'Remove project');
    await settle();
  } finally {
    globalThis.fetch = fetched;
    window.confirm = confirmed;
  }
  expect(pathname).toBe('/console');
  for (const kept of [
    '/worktrees/one',
    '/worktrees/two',
    'Check them.',
    '/home/workspaces/acme/web',
  ])
    expect(root.querySelector('main')?.textContent).toContain(kept);
  await click('button', 'Dismiss');
  expect(root.textContent).not.toContain('/worktrees/one');
});

test('a path the console does not serve lands on the overview', async () => {
  await open('/console/no-such-page');
  expect(pathname).toBe('/console');
});
