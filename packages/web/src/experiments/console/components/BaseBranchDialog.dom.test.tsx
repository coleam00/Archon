import { afterEach, beforeEach, expect, test } from 'bun:test';
import { act } from 'react';
import { installDom } from '../factory/test-dom.test-helpers';
import type { Project } from '../primitives/project';
import { invalidate } from '../store/cache';
import { K } from '../store/keys';
import { BaseBranchDialog } from './BaseBranchDialog';

const { dom, mount, settle } = await installDom();

const PROJECT: Project = {
  id: 'p',
  name: 'acme/web',
  path: '/work/web',
  defaultBranch: 'release',
  repositoryUrl: null,
  lastSyncedAt: null,
  kind: 'repo',
  itemPacks: [],
  duplicateOf: null,
  problem: null,
};

let mayAdmin: boolean;
let config: () => Response;
let answerSet: () => Response;
let posted: unknown[];
let unmount: (() => Promise<void>) | undefined;

globalThis.fetch = Object.assign(
  async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    switch (String(input)) {
      case '/api/operator/whoami':
        return Response.json({ by: null, byProof: null, role: null, mayAdmin });
      case '/api/codebases/p/config':
        return config();
      case '/api/project/set':
        posted.push(JSON.parse(String(init?.body)));
        return answerSet();
      default:
        throw new Error(`the test fetched ${String(input)}`);
    }
  },
  { preconnect: globalThis.fetch.preconnect }
);

beforeEach(() => {
  mayAdmin = true;
  config = () => Response.json({ baseBranch: { branch: 'release', source: 'project' } });
  posted = [];
});
afterEach(async () => {
  await unmount?.();
  unmount = undefined;
  invalidate(K.whoami);
  invalidate(K.project('p'));
});

async function open(): Promise<HTMLElement> {
  const mounted = await mount(<BaseBranchDialog project={PROJECT} onClose={() => undefined} />);
  unmount = mounted.unmount;
  await settle();
  return mounted.container;
}

const field = (container: HTMLElement): HTMLInputElement | null =>
  container.querySelector('input[aria-label="Saved branch"]');
const inEffect = (container: HTMLElement): string =>
  container.querySelector('section[aria-label="In effect"]')?.textContent ?? '';

async function save(container: HTMLElement, value: string): Promise<void> {
  // React tracks the value through the prototype setter; set it there so onChange fires.
  const setter = Object.getOwnPropertyDescriptor(dom.HTMLInputElement.prototype, 'value')?.set;
  const input = field(container);
  await act(async () => {
    setter?.call(input, value);
    input?.dispatchEvent(new dom.Event('input', { bubbles: true }) as unknown as Event);
  });
  await act(async () =>
    container.querySelector<HTMLButtonElement>('button[type="submit"]')?.click()
  );
  await settle();
}

test("the repository's branch is the one in effect, beside a different saved one", async () => {
  config = () => Response.json({ baseBranch: { branch: 'dev', source: 'worktree_config' } });
  const container = await open();
  expect(inEffect(container)).toContain('dev');
  expect(inEffect(container)).toContain('worktree.baseBranch');
  expect(field(container)?.value).toBe('release');
});

test('a config the server cannot read leaves the branch in effect unknown, not the saved one', async () => {
  config = () => Response.json({ error: 'Invalid worktree config' }, { status: 422 });
  const container = await open();
  expect(inEffect(container)).toContain('Invalid worktree config');
  expect(inEffect(container)).not.toContain('release');
});

test('saving an empty field clears the branch, and the branch in effect is read again', async () => {
  answerSet = () => {
    config = () => Response.json({});
    return Response.json({ project: { id: 'p', name: 'acme/web' }, baseBranch: null });
  };
  const container = await open();
  expect(inEffect(container)).toContain('release');
  await save(container, ' ');
  expect(posted).toEqual([{ project: 'p', clearBaseBranch: true }]);
  expect(inEffect(container)).not.toContain('release');
});

test('a refused branch shows the message and stays in the field', async () => {
  answerSet = () => Response.json({ error: 'No such branch: gone' }, { status: 400 });
  const container = await open();
  await save(container, 'gone');
  expect(posted).toEqual([{ project: 'p', baseBranch: 'gone' }]);
  expect(container.querySelector('[role="alert"]')?.textContent).toBe('No such branch: gone');
  expect(field(container)?.value).toBe('gone');
});

test('a branch stored without a check shows why', async () => {
  const baseBranchUnchecked = { kind: 'remote_unavailable', message: 'origin could not be read' };
  answerSet = () =>
    Response.json({
      project: { id: 'p', name: 'acme/web' },
      baseBranch: 'next',
      baseBranchUnchecked,
    });
  const container = await open();
  await save(container, 'next');
  expect(container.querySelector('[role="status"]')?.textContent).toBe(baseBranchUnchecked.message);
});

test('a member sees both branches and cannot save', async () => {
  mayAdmin = false;
  const container = await open();
  expect(inEffect(container)).toContain('release');
  expect(container.querySelector('section[aria-label="Saved branch"]')?.textContent).toContain(
    'release'
  );
  expect(field(container)).toBeNull();
  expect(container.querySelector('button[type="submit"]')).toBeNull();
});
