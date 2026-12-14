import { afterEach, expect, test } from 'bun:test';
import { Window } from 'happy-dom';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter, Route, Routes } from 'react-router';
import { NeedsYouPage } from './NeedsYouPage';
import { ProjectNeedsYouPage } from './ProjectNeedsYouPage';
import { toRun, type TextEntry, type ItemAsk, type RunsAttention } from '../primitives/run';
import { invalidate, set } from '../store/cache';
import { K } from '../store/keys';

afterEach(() => {
  for (const prefix of ['projects', 'board', 'runs']) invalidate(prefix);
});

const ask = (ref: string, project: string): ItemAsk => ({
  kind: 'attention',
  ref,
  project: { key: `acme/${project}`, codebaseId: project, name: project },
  item: { id: `item-${ref}`, projectKey: `acme/${project}`, key: 'issue-1' },
  priority: false,
  revision: 1,
  labels: {},
  pausedAt: null,
  message: `Question in ${project}`,
  form: 'select',
  options: [{ id: 'go', does: 'Goes on.', cost: 'Nothing.' }],
});

const entry = (kind: TextEntry['kind'], key: string): TextEntry => ({
  ref: `${kind}:${key}`,
  kind,
  project: { key: 'acme/web', codebaseId: 'web', name: 'web' },
  item: { id: `item-${key}`, projectKey: 'acme/web', key },
  pausedAt: null,
  lines: [`what moves ${key} on`],
});

const paused = (
  id: string,
  itemKey: string,
  attention: NonNullable<Parameters<typeof toRun>[0]['attention']>
): RunsAttention['runs'][number] =>
  toRun({
    id,
    workflow_name: id,
    codebase_id: 'web',
    item_key: itemKey,
    status: 'paused',
    started_at: '2026-12-01T00:00:00.000Z',
    attention,
    ...(attention.kind === 'awaiting_response'
      ? { metadata: { approval: { nodeId: 'gate', message: 'Ship it?', pauseId: 'p2' } } }
      : {}),
  });

/** One of every kind of thing that waits, all in the project `web`. */
const web: RunsAttention = {
  runs: [
    paused('question', 'issue-2', {
      kind: 'attention',
      runId: 'question',
      nodeId: 'ask',
      message: 'Merge it?',
      occurrence: 'p1',
      ref: 'question:p1',
      form: 'select',
      options: [{ id: 'merge', does: 'Merges it.' }],
    }),
    paused('gate', 'issue-3', {
      kind: 'awaiting_response',
      runId: 'gate',
      respondTo: { runId: 'gate', nodeId: 'gate' },
      message: 'Ship it?',
      occurrence: 'p2',
      ref: 'gate:p2',
      decisions: [{ id: 'approve' }, { id: 'reject' }],
    }),
    paused('limit', 'issue-4', {
      kind: 'usage_limit',
      runId: 'limit',
      nodeId: 'review',
      resumeAt: '2026-12-02T00:00:00.000Z',
    }),
  ],
  stuck: [
    {
      runId: 'lost',
      workflow: 'build',
      projectId: 'web',
      projectName: 'web',
      itemKey: 'issue-6',
      label: 'Owner gone',
      reason: 'The process that ran it is gone.',
      command: null,
      resumable: true,
    },
  ],
  asks: [ask('ask:a1', 'web')],
  entries: [entry('preparation_lost', 'issue-7'), entry('refused_start', 'issue-8')],
  answerRefusals: {},
  itemIds: new Set<string>(),
  refs: new Set<string>(),
  degraded: [],
};

const CARDS =
  '[data-attention-entry], [data-stuck-run-id], [data-pending-run-id], [data-needs-row]';

/** The page at `path`: each card it draws with its buttons, its status and its tab's badge. */
function page(path: string): {
  cards: string[];
  status: string;
  badge: string | undefined;
  loading: boolean;
  text: string;
} {
  const dom = new Window();
  dom.document.body.innerHTML = renderToStaticMarkup(
    <MemoryRouter initialEntries={[path]}>
      <Routes>
        <Route path="/console/needs-you" element={<NeedsYouPage />} />
        <Route path="/console/p/:projectId/needs-you" element={<ProjectNeedsYouPage />} />
      </Routes>
    </MemoryRouter>
  );
  const doc = dom.document as unknown as Document;
  const idOf = (card: Element): string =>
    ['data-attention-entry', 'data-stuck-run-id', 'data-pending-run-id', 'data-needs-row']
      .map(name => card.getAttribute(name))
      .find(id => id !== null) ?? '';
  return {
    cards: [...doc.querySelectorAll(CARDS)].map(card =>
      [idOf(card), ...[...card.querySelectorAll('button')].map(b => b.textContent)].join(' | ')
    ),
    status: doc.querySelector('[role="status"]')?.textContent ?? '',
    badge: doc.querySelector('[data-needs-count]')?.textContent ?? undefined,
    loading: doc.querySelector('[data-needs-loading]') !== null,
    text: doc.body.textContent ?? '',
  };
}

function seed(install: RunsAttention, project: RunsAttention): void {
  set(K.runsAttention, install);
  set(K.projectAttention('web'), project);
  set(K.projects, []);
  set(K.boardOrders('web'), []);
}

test("a project's tab shows every kind the install's page shows, with the same actions and count", () => {
  seed(web, web);
  const install = page('/console/needs-you');
  const project = page('/console/p/web/needs-you');
  // The ask's row names its project on the install's page only.
  expect(project.cards).toEqual(install.cards.map(card => card.replace('· web', '')));
  expect(project.cards.map(card => card.split(' | ')[0])).toEqual([
    'preparation_lost:issue-7',
    'refused_start:issue-8',
    'lost',
    'question',
    'gate',
    'limit',
    'item-ask:a1',
  ]);
  // A dismissed item would still need an answer, and the count would not be true.
  for (const card of [...project.cards, ...install.cards]) expect(card).not.toContain('Dismiss');
  expect(project.badge).toBe('7');
  expect(project.status).toMatch(/^7\b/);
  expect(install.status).toMatch(/^7\b/);
});

test("the install's page adds the other projects' items", () => {
  seed({ ...web, asks: [...web.asks, ask('ask:b1', 'docs')] }, web);
  expect(page('/console/needs-you').cards.map(card => card.split(' | ')[0])).toContain(
    'item-ask:b1'
  );
  expect(page('/console/needs-you').status).toMatch(/^8\b/);
});

test("the tab's item filter takes in paused and owner-gone runs", () => {
  seed(web, web);
  const filtered = page('/console/p/web/needs-you?item=2,6');
  expect(filtered.cards.map(card => card.split(' | ')[0])).toEqual(['lost', 'question']);
  expect(filtered.status).toMatch(/^2\b/);
});

test("before the list is read, the install's page does not say nothing needs you", () => {
  const reading = page('/console/needs-you');
  expect(reading.status).not.toBe('');
  expect(reading.status).not.toMatch(/\d/);
  expect(reading.loading).toBe(true);
  expect(reading.text).not.toContain('Nothing needs you');
});

test('a list the server could not read in full is never shown as nothing to do', () => {
  const none = { ...web, runs: [], stuck: [], asks: [], entries: [] };
  seed(none, none);
  expect(page('/console/needs-you').text).toContain('Nothing needs you.');
  const partial = {
    ...none,
    degraded: [
      { type: 'degraded' as const, reason: 'run_unreadable' as const, runId: 'broken-run' },
    ],
  };
  seed(partial, partial);
  for (const path of ['/console/needs-you', '/console/p/web/needs-you']) {
    const { text } = page(path);
    expect(text).not.toContain('Nothing needs you');
    expect(text).toContain('broken-run');
    expect(text).toContain('Try again');
  }
  // What could be read is still shown beside it.
  seed({ ...web, degraded: partial.degraded }, web);
  expect(page('/console/needs-you').cards).toHaveLength(7);
  expect(page('/console/needs-you').text).toContain('Try again');
});
