import { expect, test } from 'bun:test';
import { Window } from 'happy-dom';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router';
import type { components } from '@/lib/api.generated';
import { toStuckRuns } from '../primitives/run';
import { NO_ITEM_ASKS } from './ItemAsksSection';
import { PendingInputList } from './PendingInputList';

type Item = components['schemas']['RunsNeedingAttentionResponse']['items'][number];

const base = (id: string, parentRunId: string | null = null) => ({
  ref: id,
  project: { key: 'p', codebaseId: 'cb-1', name: 'demo' },
  item: { id: 'i-1', projectKey: 'p', key: 'issue-1' },
  priority: false,
  revision: 1,
  labels: {},
  pausedAt: null,
  run: {
    id,
    workflow: 'build',
    parentRunId,
    fanOut: null,
    context: { artifactsDir: null, transcript: null, workingPath: null, branch: null },
  },
});

/** Each card's run, buttons and text, for the queue's entries as the server sends them. */
function cards(items: Item[]): { run: string | null; buttons: string[]; text: string }[] {
  const dom = new Window();
  dom.document.body.innerHTML = renderToStaticMarkup(
    <MemoryRouter>
      <PendingInputList
        waiting={{ runs: [], stuck: toStuckRuns(items), entries: [] }}
        showProject={false}
        keep={() => undefined}
        itemAsks={NO_ITEM_ASKS}
      />
    </MemoryRouter>
  );
  return [...dom.document.querySelectorAll('[data-stuck-run-id]')].map(card => ({
    run: card.getAttribute('data-stuck-run-id'),
    buttons: [...card.querySelectorAll('button')].map(button => button.textContent ?? ''),
    text: card.textContent ?? '',
  }));
}

test('a parent and its sub-run whose process is gone are two cards on one item, each resumable', () => {
  const shown = cards([
    { ...base('parent'), kind: 'owner_lost', observedStatus: 'running' },
    { ...base('child', 'parent'), kind: 'owner_lost', observedStatus: 'running' },
  ]);
  expect(shown.map(card => card.run)).toEqual(['parent', 'child']);
  for (const card of shown) {
    expect(card.buttons).toEqual(['Resume', 'Abandon']);
    expect(card.text).toContain('Owner gone');
    expect(card.text).toContain('#1');
  }
});

test('a run that never began offers no resume, and an admitted one reads Not started with the command that starts it', () => {
  const [subRun, admitted] = cards([
    { ...base('child', 'parent'), kind: 'owner_lost', observedStatus: 'pending' },
    {
      ...base('start-1'),
      kind: 'owner_lost',
      observedStatus: 'pending',
      start: { requestId: 'start-1', hostId: 'h1' },
    },
  ]);
  expect(subRun?.buttons).toEqual(['Abandon']);
  expect(subRun?.text).not.toContain('archon trigger');
  expect(admitted?.buttons).toEqual(['Abandon']);
  expect(admitted?.text).toContain('archon start execute start-1 --host h1');
  // It never began, so it has no owner to lose; a sub-run that was handed out did.
  expect(admitted?.text).toContain('Not started');
  expect(admitted?.text).not.toContain('Owner gone');
  expect(subRun?.text).toContain('Owner gone');
});

test('a paused run nothing can read or continue says why, and is not shown as waiting for an answer', () => {
  const shown = cards([
    {
      ...base('broken'),
      kind: 'unreadable',
      reason: 'paused_without_wait',
      detail: 'no gate recorded',
    },
    {
      ...base('given-up'),
      kind: 'unreadable',
      reason: 'continuation_given_up',
      detail: 'the worktree it runs in was removed',
    },
    {
      ...base('unconnected'),
      kind: 'unreadable',
      reason: 'requirement_unmet',
      detail: 'its user has no GitHub connection',
    },
  ]);
  expect(shown[0]?.text).toContain('Repair needed');
  expect(shown[0]?.text).toContain('no gate recorded');
  expect(shown[1]?.text).toContain('Cannot continue');
  expect(shown[1]?.text).toContain('the worktree it runs in was removed');
  expect(shown[2]?.text).toContain('GitHub not connected');
  expect(shown[2]?.text).toContain('its user has no GitHub connection');
  // Only the last can go on as it is, once its user connected.
  expect(shown.map(card => card.buttons.includes('Resume'))).toEqual([false, false, true]);
});
