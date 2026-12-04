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

test("the preview feed uses the Runs page's Cards | Rows toggle and Show details switch", async () => {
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

  expect(root.querySelector('article')?.textContent).not.toContain('Cancel');
  await act(async () => details?.click());
  expect(root.querySelector('article')?.textContent).toContain('Cancel');

  await act(async () => rows?.click());
  expect(root.querySelector('article')).toBeNull();
});
