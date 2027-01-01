import { afterEach, expect, test } from 'bun:test';
import { act } from 'react';
import { installDom } from '../factory/test-dom.test-helpers';
import type { Project } from '../primitives/project';

const { mount } = await installDom();
// Loaded after the window exists: react-dom reads it when it loads.
const { ProjectRow } = await import('./ProjectRow');

let unmount: (() => Promise<void>) | undefined;
afterEach(async () => {
  await unmount?.();
  unmount = undefined;
});

const PROJECT: Project = {
  id: 'p1',
  name: 'acme/web-2',
  path: '/work/web-2',
  defaultBranch: null,
  repositoryUrl: 'https://github.com/acme/web',
  lastSyncedAt: null,
  kind: 'repo',
  itemPacks: [],
  duplicateOf: null,
  problem: null,
};
const PROBLEM = {
  kind: 'missing_checkout',
  message: 'Checkout is missing. Run `archon project move --project acme/web-2 --path <path>`.',
} as const;

async function row(fields: Partial<Project>, selected: boolean, onClick = (): void => undefined) {
  const mounted = await mount(
    <ProjectRow project={{ ...PROJECT, ...fields }} selected={selected} onClick={onClick} />
  );
  unmount = mounted.unmount;
  return mounted.container;
}

test('a second checkout names the project that stands for its remote', async () => {
  const container = await row({ duplicateOf: { id: 'p0', name: 'acme/web' } }, false);
  expect(container.textContent).toContain('second checkout of acme/web');
});

test('a checkout problem is marked on a row that is not selected, with its message on the mark', async () => {
  const container = await row({ problem: PROBLEM }, false);
  expect(container.querySelector(`[title="${PROBLEM.message}"]`)?.textContent).toBe(
    'checkout missing'
  );
  expect(container.textContent).not.toContain(PROBLEM.message);
});

test('the selected row gives the repair as the server words it, and a click in it does not open the project', async () => {
  let opened = 0;
  const container = await row({ problem: PROBLEM }, true, () => {
    opened += 1;
  });
  const note = [...container.querySelectorAll('div')].find(
    element => element.textContent === PROBLEM.message
  );
  if (note === undefined) throw new Error('the message is not shown');
  await act(async () => {
    note.click();
  });
  expect(opened).toBe(0);
  await act(async () => {
    (container.querySelector('[role="button"]') as HTMLElement).click();
  });
  expect(opened).toBe(1);
});

test('removing a project waits for the confirmation: cancelling does nothing, accepting removes it', async () => {
  let removed = 0;
  const mounted = await mount(
    <ProjectRow
      project={PROJECT}
      selected={false}
      onClick={() => undefined}
      onRemove={async () => {
        removed += 1;
      }}
    />
  );
  unmount = mounted.unmount;

  let asked = 0;
  const answerRemoval = async (answer: boolean): Promise<void> => {
    window.confirm = () => {
      asked += 1;
      return answer;
    };
    await act(async () => {
      mounted.container.querySelector<HTMLElement>('[aria-label="More actions"]')?.click();
    });
    await act(async () => {
      [...mounted.container.querySelectorAll<HTMLElement>('[role="menuitem"]')]
        .find(item => item.textContent === 'Remove project')
        ?.click();
    });
  };

  const original = window.confirm;
  try {
    await answerRemoval(false);
    expect({ asked, removed }).toEqual({ asked: 1, removed: 0 });
    await answerRemoval(true);
    expect({ asked, removed }).toEqual({ asked: 2, removed: 1 });
  } finally {
    window.confirm = original;
  }
});
