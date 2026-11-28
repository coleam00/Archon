import { afterEach, expect, test } from 'bun:test';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router';
import { NeedsYouPage } from './NeedsYouPage';
import type { ItemAsk, UnheldAttentionItem } from '../primitives/run';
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

test('renders derived unheld items waiting on the operator with no holding run', () => {
  const nextMember: UnheldAttentionItem = {
    kind: 'next_member_ready',
    ref: 'next-member:item-2',
    project: { key: 'acme/web', codebaseId: 'web', name: 'web' },
    item: { id: 'item-2', projectKey: 'acme/web', key: 'issue-10-b', title: 'Part B' },
    priority: false,
    revision: 42,
    labels: {},
    pausedAt: null,
    waitedOn: [{ itemKey: 'issue-10-a', status: 'merged' }],
    reading: { predecessorCount: 1 },
    startCommand: 'archon workflow run build --item issue-10-b',
  };
  set(K.runsAttention, {
    runs: [],
    ownerLost: [],
    asks: [],
    unheldItems: [nextMember],
    answerRefusals: {},
    itemIds: new Set<string>(['item-2']),
    refs: new Set<string>(['next-member:item-2']),
    degraded: [],
  });
  const html = renderToStaticMarkup(
    <MemoryRouter>
      <NeedsYouPage />
    </MemoryRouter>
  );
  expect(html).toContain('data-unheld-ref="next-member:item-2"');
  expect(html).toContain('Next member ready');
  expect(html).toContain('archon workflow run build --item issue-10-b');
});
