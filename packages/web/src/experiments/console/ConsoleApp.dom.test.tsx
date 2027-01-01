/**
 * The console's navigation as mounted: each link the rail offers opens a page of its own, and
 * a path the console does not serve lands on the overview. A rail link whose route is gone
 * would fall through to the overview instead, so the first test fails on it.
 */
import { afterEach, expect, test } from 'bun:test';
import { act } from 'react';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router';
import { installDom, type Mounted } from './factory/test-dom.test-helpers';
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

test('a path the console does not serve lands on the overview', async () => {
  await open('/console/no-such-page');
  expect(pathname).toBe('/console');
});
