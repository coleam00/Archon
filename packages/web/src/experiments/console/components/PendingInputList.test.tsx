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

const move = (action: 'resume' | 'abandon', via: 'server' | 'terminal' = 'server') => ({
  action,
  via,
  command: `archon workflow ${action} --run r`,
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
  const lost = {
    kind: 'owner_lost' as const,
    observedStatus: 'running' as const,
    moves: [move('resume'), move('abandon')],
  };
  const shown = cards([
    { ...base('parent'), ...lost },
    { ...base('child', 'parent'), ...lost },
  ]);
  expect(shown.map(card => card.run)).toEqual(['parent', 'child']);
  for (const card of shown) {
    expect(card.buttons).toEqual(['Resume', 'Abandon']);
    expect(card.text).toContain('Owner gone');
    expect(card.text).toContain('#1');
  }
});

test('a run that never began shows only the moves the engine gives, and an admitted one reads Not started with the command that starts it', () => {
  const [subRun, admitted] = cards([
    {
      ...base('child', 'parent'),
      kind: 'owner_lost',
      observedStatus: 'pending',
      moves: [move('abandon')],
    },
    {
      ...base('start-1'),
      kind: 'owner_lost',
      observedStatus: 'pending',
      start: { requestId: 'start-1', hostId: 'h1' },
      moves: [
        {
          action: 'execute',
          via: 'terminal',
          command: 'archon start execute start-1 --host h1',
        },
        move('abandon'),
      ],
    },
  ]);
  expect(subRun?.buttons).toEqual(['Abandon']);
  expect(subRun?.text).not.toContain('archon ');
  expect(admitted?.buttons).toEqual(['Abandon']);
  expect(admitted?.text).toContain('archon start execute start-1 --host h1');
  // It never began, so it has no owner to lose; a sub-run that was handed out did.
  expect(admitted?.text).toContain('Not started');
  expect(admitted?.text).not.toContain('Owner gone');
  expect(subRun?.text).toContain('Owner gone');
});

test("a paused run nothing can read or continue shows the engine's reason and moves", () => {
  const unreadable = { kind: 'unreadable' as const, detail: 'run archon workflow resume' };
  const [broken, givenUp, unreadableSource, unconnected, container] = cards([
    {
      ...base('broken'),
      ...unreadable,
      reason: 'paused_without_wait',
      cause: 'no wait recorded',
      moves: [move('resume'), move('abandon')],
    },
    {
      ...base('given-up'),
      ...unreadable,
      reason: 'continuation_given_up',
      cause: 'the worktree it runs in was removed',
      moves: [move('abandon')],
    },
    {
      ...base('unreadable-source'),
      ...unreadable,
      reason: 'continuation_given_up',
      cause: 'a host could not read its source',
      moves: [move('resume'), move('abandon')],
    },
    {
      ...base('unconnected'),
      ...unreadable,
      reason: 'requirement_unmet',
      cause: 'its user has no GitHub connection',
      moves: [move('resume'), move('abandon')],
    },
    {
      ...base('container'),
      ...unreadable,
      reason: 'source_release_not_continued',
      cause: 'a container run is only resumed by hand',
      moves: [move('resume', 'terminal'), move('abandon')],
    },
  ]);
  expect(broken?.text).toContain('Repair needed');
  expect(broken?.text).toContain('no wait recorded');
  expect(broken?.text).not.toContain('archon ');
  expect(broken?.buttons).toEqual(['Resume', 'Abandon']);
  expect(givenUp?.text).toContain('Cannot continue');
  expect(givenUp?.text).toContain('the worktree it runs in was removed');
  expect(givenUp?.buttons).toEqual(['Abandon']);
  // Both give-ups share a reason; only their moves tell them apart.
  expect(unreadableSource?.buttons).toEqual(['Resume', 'Abandon']);
  expect(unconnected?.text).toContain('GitHub not connected');
  expect(unconnected?.buttons).toEqual(['Resume', 'Abandon']);
  // The server refuses to resume it, so the card gives the command instead of a button.
  expect(container?.buttons).toEqual(['Abandon']);
  expect(container?.text).toContain('resume it with archon workflow resume --run r');
});
