/**
 * The Runs page mounted and pressed: the Cards | Rows toggle and the "Show details" switch
 * change the active runs' layout, and this browser remembers both across a remount. The
 * static renders in `RunsPage.test.tsx` cover what a first paint shows.
 */
import { afterAll, afterEach, expect, test } from 'bun:test';
import { act } from 'react';
import { MemoryRouter } from 'react-router';
import { installDom } from '../factory/test-dom.test-helpers';
import { activeRuns } from '../components/run-views.test-fixtures';
import { invalidate, set } from '../store/cache';
import { K } from '../store/keys';

const { titledRun } = activeRuns();

const { dom, mount: mountTree } = await installDom();
// Loaded after the window exists: react-dom reads it when it loads.
const { RunsPage } = await import('./RunsPage');

const storage = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
Object.defineProperty(globalThis, 'localStorage', {
  configurable: true,
  value: dom.localStorage,
});
afterAll(() => {
  if (storage) Object.defineProperty(globalThis, 'localStorage', storage);
  else Reflect.deleteProperty(globalThis, 'localStorage');
});

let unmount: (() => Promise<void>) | undefined;
afterEach(async () => {
  await unmount?.();
  unmount = undefined;
  dom.localStorage.clear();
  invalidate('runs');
});

async function mount(url = '/'): Promise<HTMLElement> {
  await unmount?.();
  set(K.runs('all'), {
    runs: [titledRun],
    total: 1,
    counts: { all: 1, running: 1, paused: 0, failed: 0, cancelled: 0, completed: 0, pending: 0 },
  });
  set(K.runsAttention, { runs: [], ownerLost: [], degraded: [] });
  const mounted = await mountTree(
    <MemoryRouter initialEntries={[url]}>
      <RunsPage />
    </MemoryRouter>
  );
  unmount = mounted.unmount;
  return mounted.container;
}

async function press(element: Element | null | undefined): Promise<void> {
  expect(element).toBeTruthy();
  await act(async () => (element as HTMLElement).click());
}

const segment = (root: HTMLElement, label: string): HTMLElement | undefined =>
  [...root.querySelectorAll<HTMLElement>('[aria-label="Runs view"] button')].find(
    button => button.textContent === label
  );
const detailsSwitch = (root: HTMLElement): Element | null => root.querySelector('[role="switch"]');
const headings = (root: HTMLElement): string[] =>
  [...root.querySelectorAll('h4')].map(heading => heading.textContent ?? '');

test('the page opens on cards, switches to rows, and keeps rows across a remount', async () => {
  let root = await mount();
  expect(segment(root, 'Cards')?.getAttribute('aria-pressed')).toBe('true');
  expect(root.querySelector('article[data-run-id]')).not.toBeNull();

  await press(segment(root, 'Rows'));
  expect(segment(root, 'Rows')?.getAttribute('aria-pressed')).toBe('true');
  expect(root.querySelector('article')).toBeNull();
  expect(root.querySelector('[data-run-id]')).not.toBeNull();
  expect(root.textContent).toContain('Progress');

  root = await mount();
  expect(segment(root, 'Rows')?.getAttribute('aria-pressed')).toBe('true');
  expect(root.querySelector('article')).toBeNull();
});

test('"Show details" expands the runs in both views and is remembered', async () => {
  let root = await mount();
  expect(root.querySelector('article')?.textContent).not.toContain('Cancel');

  await press(detailsSwitch(root));
  expect(detailsSwitch(root)?.getAttribute('aria-checked')).toBe('true');
  expect(root.querySelector('article')?.textContent).toContain('Cancel');

  await press(segment(root, 'Rows'));
  expect(headings(root)).toEqual(['Steps', 'Last message', 'Run']);
  expect(root.querySelector('[data-run-id]')?.textContent).toContain('Cancel');

  root = await mount();
  expect(detailsSwitch(root)?.getAttribute('aria-checked')).toBe('true');
  expect(headings(root)).toEqual(['Steps', 'Last message', 'Run']);
});

test('the Runs page lists only real runs, whatever its URL asks for', async () => {
  const root = await mount('/?demo=1');
  const shown = [...root.querySelectorAll('[data-run-id]')].map(el =>
    el.getAttribute('data-run-id')
  );
  expect(shown).toEqual([titledRun.id]);
});
