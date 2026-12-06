import { afterEach, expect, test } from 'bun:test';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router';
import { NeedsYouPage } from './NeedsYouPage';
import { waitingCount } from '../lib/pending-input';
import type { AttentionEntry, ItemAsk } from '../primitives/run';
import { invalidate, set } from '../store/cache';
import { K } from '../store/keys';

afterEach(() => {
  invalidate('runs');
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

test('asks from every project are on the one page, each answerable by its ref', () => {
  set(K.runsAttention, {
    runs: [],
    ownerLost: [],
    asks: [ask('ask:a1', 'web'), ask('ask:b1', 'docs')],
    entries: [],
    answerRefusals: {},
    itemIds: new Set<string>(),
    refs: new Set<string>(),
    degraded: [],
  });
  const html = renderToStaticMarkup(
    <MemoryRouter>
      <NeedsYouPage />
    </MemoryRouter>
  );
  expect(html).toContain('data-ask-ref="ask:a1"');
  expect(html).toContain('data-ask-ref="ask:b1"');
});

test("a stopped item shows with its project and the CLI's lines, and counts as waiting", () => {
  const entry: AttentionEntry = {
    ref: 'stopped:run-1',
    kind: 'stopped',
    project: { key: 'acme/web', codebaseId: 'web', name: 'web' },
    item: { id: 'item-1', projectKey: 'acme/web', key: 'issue-198' },
    pausedAt: null,
    lines: [
      'start it again from its record, which closes this: archon workflow run --supersedes run-1',
    ],
  };
  set(K.runsAttention, {
    runs: [],
    ownerLost: [],
    asks: [ask('ask:a1', 'docs')],
    entries: [entry],
    answerRefusals: {},
    itemIds: new Set<string>(),
    refs: new Set<string>(),
    degraded: [],
  });
  const html = renderToStaticMarkup(
    <MemoryRouter>
      <NeedsYouPage />
    </MemoryRouter>
  );
  expect(html).toContain('data-attention-entry="stopped:run-1"');
  expect(html).toContain('· web');
  expect(html).toContain('archon workflow run --supersedes run-1');
  expect(html).toContain('2 waiting, across every project');
});

test("the rail's badge counts a stopped item that waits alone, as the page does", () => {
  const stopped: AttentionEntry = {
    ref: 'stopped:run-1',
    kind: 'stopped',
    project: null,
    pausedAt: null,
    item: undefined,
    lines: ['build failed'],
  };
  expect(waitingCount({ runs: [], ownerLost: [], asks: [], entries: [stopped] })).toBe(1);
});
