/**
 * The preview's sample feed is driven by the Runs page's own view controls, so the preview
 * shows the controls an operator uses and the two cannot drift apart.
 */
import { afterEach, expect, test } from 'bun:test';
import { act } from 'react';
import { MemoryRouter } from 'react-router';
import { installDom } from '../factory/test-dom.test-helpers';

const { mount } = await installDom();
// Loaded after the window exists: react-dom reads it when it loads.
const { RunsFeedPreview } = await import('./PreviewPage');

let unmount: (() => Promise<void>) | undefined;
afterEach(async () => {
  await unmount?.();
  unmount = undefined;
});

const SAMPLE_TITLE = 'A worktree whose creation times out in a large repository is left behind';

test('the preview lays its sample runs out as cards, expands them with Show details, and lists them as rows', async () => {
  const mounted = await mount(
    <MemoryRouter>
      <RunsFeedPreview />
    </MemoryRouter>
  );
  unmount = mounted.unmount;
  const root = mounted.container;
  const details = root.querySelector<HTMLElement>('[role="switch"]');
  const rows = [...root.querySelectorAll<HTMLElement>('[aria-label="Runs view"] button')].find(
    button => button.textContent === 'Rows'
  );
  expect(details?.textContent).toBe('Show details');
  expect(rows).toBeDefined();

  const sample = (): Element | null => root.querySelector('[data-run-id="demo-running-1"]');
  expect(sample()?.tagName).toBe('ARTICLE');
  expect(sample()?.textContent).toContain(SAMPLE_TITLE);
  expect(sample()?.textContent).not.toContain('Cancel');
  await act(async () => details?.click());
  expect(sample()?.textContent).toContain('Cancel');

  await act(async () => rows?.click());
  expect(root.querySelector('article')).toBeNull();
  expect(sample()?.textContent).toContain(SAMPLE_TITLE);
});
