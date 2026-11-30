/**
 * The forge tab mounted, for what it reads again: the read on screen stays while a refresh
 * runs, a refresh that fails is never shown as one that worked, and a failed read of the
 * forge or of the project's workflows can be tried again. The static renders in
 * `ForgePage.test.tsx` cover what the tab draws.
 */
import { afterEach, expect, test } from 'bun:test';
import { act } from 'react';
import { MemoryRouter, Route, Routes } from 'react-router';
import { installDom } from '../factory/test-dom.test-helpers';
import type { Project } from '../primitives/project';
import type { ForgeProject } from '../lib/project-forge';
import { invalidate, set } from '../store/cache';
import { K } from '../store/keys';

const { mount, settle } = await installDom();
// Loaded after the window exists: react-dom reads it when it loads.
const { ForgePage } = await import('./ForgePage');

const WEB = 'https://forge.example/acme/archon';
const PROJECT: Project = {
  id: 'p1',
  name: 'Archon',
  path: '/work/archon',
  defaultBranch: 'dev',
  repositoryUrl: `${WEB}.git`,
  lastSyncedAt: null,
  kind: 'repo',
  itemPacks: [],
};

function forge(overview: ForgeProject['overview']): ForgeProject {
  return {
    kind: 'forge',
    forge: { name: 'GitLab' },
    repo: { host: 'forge.example', path: 'acme/archon' },
    plugin: { name: 'gitlab', version: '1' },
    overview,
  };
}

function forgeRead(syncedAt: string, openIssues: number): ForgeProject {
  return forge({
    status: 'ok',
    syncedAt,
    value: {
      repo: { host: 'forge.example', path: 'acme/archon' },
      since: '2026-11-20T12:00:00.000Z',
      url: WEB,
      name: 'acme/archon',
      description: null,
      stats: { issues_open: { count: openIssues, url: `${WEB}/issues` } },
    },
  });
}

const json = (body: unknown, status = 200): Response =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });

const BEFORE = forgeRead('2026-11-27T12:00:07.000Z', 217);
const REFUSED = forge({
  status: 'failed',
  error: { kind: 'rate_limited', message: 'The forge said to slow down.' },
});
/** What the page's ordinary read of the forge gets. */
let shown: ForgeProject = BEFORE;
/** How the server answers `?refresh=true`; each test that refreshes sets it. */
let answerRefresh: () => Promise<Response>;
let refreshes = 0;
/** How the server answers the workflow list, for a test that does not seed it. */
let answerWorkflows: () => Promise<Response>;
let workflowReads = 0;
globalThis.fetch = Object.assign(
  async (input: RequestInfo | URL): Promise<Response> => {
    const url = String(input);
    if (url === '/api/codebases/p1/forge') return json(shown);
    if (url === '/api/codebases/p1/forge?refresh=true') {
      refreshes++;
      return answerRefresh();
    }
    if (url.startsWith('/api/workflows?')) {
      workflowReads++;
      return answerWorkflows();
    }
    throw new Error(`the test fetched ${url}`);
  },
  { preconnect: globalThis.fetch.preconnect }
);

let unmount: (() => Promise<void>) | undefined;
afterEach(async () => {
  await unmount?.();
  unmount = undefined;
  refreshes = 0;
  workflowReads = 0;
  shown = BEFORE;
  for (const prefix of ['project', 'workflows', 'project-forge']) invalidate(prefix);
});

async function mountForge({ seedWorkflows = true } = {}): Promise<{
  page: HTMLElement;
  button: (label?: string) => HTMLButtonElement;
  synced: () => string;
}> {
  set(K.project(PROJECT.id), PROJECT);
  set(K.projectForge(PROJECT.id), shown);
  if (seedWorkflows) set(K.workflows(PROJECT.path), { workflows: [], recommended: [] });
  const mounted = await mount(
    <MemoryRouter initialEntries={[`/console/p/${PROJECT.id}/forge`]}>
      <Routes>
        <Route path="console/p/:projectId/forge" element={<ForgePage />} />
      </Routes>
    </MemoryRouter>
  );
  unmount = mounted.unmount;
  await settle();
  const page = mounted.container;
  return {
    page,
    button: (label = 'Refresh') => {
      const found = [...page.querySelectorAll('button')].find(button =>
        button.textContent?.startsWith(label)
      );
      if (found === undefined) throw new Error(`no ${label} button`);
      return found;
    },
    synced: () =>
      [...page.querySelectorAll('p')].find(line => line.textContent?.startsWith('Synced'))
        ?.textContent ?? '',
  };
}

const click = (button: HTMLButtonElement): Promise<void> =>
  act(async () => {
    button.click();
  });

test('Refresh is busy and unclickable while it runs, keeps the read on screen, then shows the new one', async () => {
  let answer = (_response: Response): void => undefined;
  answerRefresh = () =>
    new Promise(resolve => {
      answer = resolve;
    });
  const { page, button, synced } = await mountForge();
  expect(button().textContent).toBe('Refresh');
  expect(button().disabled).toBe(false);
  const syncedBefore = synced();

  await click(button());
  expect(button().textContent).toBe('Refreshing…');
  expect(button().getAttribute('aria-disabled')).toBe('true');
  await click(button());
  expect(refreshes).toBe(1);
  // No blank flash: the earlier read is still drawn.
  expect(page.textContent).toContain('217');
  expect(synced()).toBe(syncedBefore);

  answer(json(forgeRead('2026-11-27T12:03:42.000Z', 218)));
  await settle();
  expect(page.textContent).toContain('218');
  expect(page.textContent).not.toContain('217');
  expect(synced()).not.toBe(syncedBefore);
  expect(synced()).toContain(':42');
  expect(button().textContent).toBe('Refresh');
  expect(button().getAttribute('aria-disabled')).toBe('false');
  expect(page.querySelector('[role="alert"]')).toBeNull();
});

test('a refresh the server could not answer keeps the earlier read and says the refresh failed', async () => {
  answerRefresh = async () => json({ error: 'Failed to read the project forge' }, 500);
  const { page, button, synced } = await mountForge();
  const syncedBefore = synced();

  await click(button());
  await settle();
  expect(page.querySelector('[role="alert"]')?.textContent).toContain(
    'Failed to read the project forge'
  );
  expect(page.textContent).toContain('217');
  expect(synced()).toBe(syncedBefore);
  expect(button().getAttribute('aria-disabled')).toBe('false');
});

test('a refresh the forge refused shows the failed read, not the earlier counts', async () => {
  answerRefresh = async () => json(REFUSED);
  const { page, button } = await mountForge();

  await click(button());
  await settle();
  expect(page.textContent).toContain('GitLab could not be read (rate_limited)');
  expect(page.textContent).toContain('The forge said to slow down.');
  expect(page.textContent).not.toContain('217');
  expect(page.textContent).not.toContain('Synced');
});

test('Try again is busy while it reads the forge again, then shows the read', async () => {
  shown = REFUSED;
  let answer = (_response: Response): void => undefined;
  answerRefresh = () =>
    new Promise(resolve => {
      answer = resolve;
    });
  const { page, button } = await mountForge();
  expect(page.textContent).toContain('GitLab could not be read (rate_limited)');

  await click(button('Try again'));
  expect(button('Trying again').getAttribute('aria-disabled')).toBe('true');
  await click(button('Trying again'));
  expect(refreshes).toBe(1);

  answer(json(BEFORE));
  await settle();
  expect(page.textContent).toContain('217');
  expect(page.textContent).not.toContain('could not be read');
});

test('the feed segments show only the chosen kind', async () => {
  const listed = (kind: 'issue' | 'pr', number: number) => ({
    ref: { repo: { host: 'forge.example', path: 'acme/archon' }, number },
    kind,
    url: `${WEB}/${kind === 'pr' ? 'pull' : 'issues'}/${String(number)}`,
    state: 'open' as const,
    title: `${kind} ${String(number)}`,
    updatedAt: `2026-11-26T1${String(number)}:00:00Z`,
  });
  const read = forgeRead('2026-11-27T12:00:07.000Z', 217);
  if (read.overview.status !== 'ok') throw new Error('the fixture read failed');
  shown = forge({
    ...read.overview,
    value: {
      ...read.overview.value,
      pull_requests: [listed('pr', 1)],
      issues: [listed('issue', 2), listed('issue', 3)],
    },
  });
  const { page, button } = await mountForge();
  const titles = () => [...page.querySelectorAll('li a[target="_blank"]')].map(a => a.textContent);
  expect(titles()).toEqual(['issue 3', 'issue 2', 'pr 1']);
  expect(button('All').getAttribute('aria-pressed')).toBe('true');

  await click(button('Pull/merge requests'));
  expect(titles()).toEqual(['pr 1']);
  expect(button('Pull/merge requests').getAttribute('aria-pressed')).toBe('true');
  expect(button('All').getAttribute('aria-pressed')).toBe('false');

  await click(button('Issues'));
  expect(titles()).toEqual(['issue 3', 'issue 2']);

  await click(button('All'));
  expect(titles()).toHaveLength(3);
});

test('a workflow list that failed says Review and Ship are not offered, and can be read again', async () => {
  answerWorkflows = async () => json({ error: 'Failed to list workflows' }, 500);
  const { page, button } = await mountForge({ seedWorkflows: false });
  expect(page.querySelector('[role="alert"]')?.textContent).toContain(
    'Review and Ship are not offered'
  );
  expect(page.textContent).toContain('217');

  answerWorkflows = async () => json({ workflows: [], recommended: [] });
  await click(button('Try again'));
  await settle();
  expect(workflowReads).toBe(2);
  expect(page.querySelector('[role="alert"]')).toBeNull();
});
