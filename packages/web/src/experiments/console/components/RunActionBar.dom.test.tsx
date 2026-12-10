import { afterEach, expect, test } from 'bun:test';
import { act } from 'react';
import { MemoryRouter } from 'react-router';
import { installDom } from '../factory/test-dom.test-helpers';
import { toRun } from '../primitives/run';
import { RunActionBar } from './RunActionBar';

const { mount, settle } = await installDom();

let answer: () => Response;
globalThis.fetch = Object.assign(async (): Promise<Response> => answer(), {
  preconnect: globalThis.fetch.preconnect,
});

let unmount: (() => Promise<void>) | undefined;
afterEach(async () => {
  await unmount?.();
  unmount = undefined;
});

const run = toRun({
  id: 'failed-run',
  workflow_name: 'deliver',
  codebase_id: null,
  status: 'failed',
  started_at: '2026-12-07T10:00:00.000Z',
});

async function clickResume(): Promise<HTMLElement> {
  const mounted = await mount(
    <MemoryRouter>
      <RunActionBar run={run} />
    </MemoryRouter>
  );
  unmount = mounted.unmount;
  const resume = [...mounted.container.querySelectorAll('button')].find(
    b => b.textContent === 'Resume'
  );
  if (!resume) throw new Error('no Resume button');
  await act(async () => resume.click());
  await settle();
  return mounted.container;
}

const hasResume = (container: HTMLElement): boolean =>
  [...container.querySelectorAll('button')].some(b => b.textContent === 'Resume');

test('a resume refused for a held checkout says so where it was clicked and links the holder', async () => {
  const error =
    'The checkout of run failed-run is held by run holder-run-1. Resume it once that run ends.';
  answer = () =>
    Response.json(
      { error, refusal: { kind: 'checkout_held', holderRunId: 'holder-run-1' } },
      { status: 409 }
    );
  const container = await clickResume();
  expect(container.textContent).toContain(error);
  const link = container.querySelector('a');
  expect(link?.getAttribute('href')).toBe('/console/r/holder-run-1');
  expect(link?.textContent).toBe('Open run holder-r');
  // Resuming can work once the holder ends.
  expect(hasResume(container)).toBe(true);
});

test('a resume the run can never take shows the reason and offers Resume no more', async () => {
  const error = 'The worktree of run failed-run was removed.';
  answer = () => Response.json({ error, refusal: { kind: 'checkout_released' } }, { status: 409 });
  const container = await clickResume();
  expect(container.textContent).toContain(error);
  expect(container.querySelector('a')).toBeNull();
  expect(hasResume(container)).toBe(false);
});

test('an accepted resume shows what the server started', async () => {
  answer = () => Response.json({ success: true, message: 'Resuming workflow: deliver' });
  const container = await clickResume();
  expect(container.querySelector('[role="status"]')?.textContent).toBe(
    'Resuming workflow: deliver'
  );
  expect(container.querySelector('.text-error')).toBeNull();
});
