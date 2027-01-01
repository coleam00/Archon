import { describe, expect, test } from 'bun:test';
import { Window } from 'happy-dom';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router';
import type { Run } from '../primitives/run';
import { RunsFeed, type RunsFeedProps } from './RunsFeed';
import { activeRuns, visible } from './run-views.test-fixtures';

const { keyOnlyRun, noItemRun, titledRun } = activeRuns();

// The console shows the wording the server serves, verbatim. The fixture's text cannot be
// rebuilt from its binding and cause, so a console that worded the origin itself fails here.
const LABEL = 'served wording for research-lane';
const ORIGIN: NonNullable<Run['startOrigin']> = {
  bindingId: 'research-lane',
  cause: { kind: 'receipt', receiptId: 'r-1', sourceInstanceId: 'manual-research' },
  text: LABEL,
};

function feed(runs: Run[], view: RunsFeedProps['view']): string {
  return visible(
    renderToStaticMarkup(
      <MemoryRouter>
        <RunsFeed
          runs={runs}
          waiting={[]}
          refused={[]}
          showProject={false}
          draftProject={null}
          selectedRunId={null}
          recentLabel="Recent"
          view={view}
          expanded={false}
          notice={null}
          keep={() => undefined}
        />
      </MemoryRouter>
    )
  );
}

describe('a run a binding started with no message', () => {
  const onItem: Run = { ...keyOnlyRun, id: 'run-item', userMessage: '', startOrigin: ORIGIN };
  const noItem: Run = { ...noItemRun, id: 'run-none', userMessage: '', startOrigin: ORIGIN };
  const ended: Run = {
    ...onItem,
    id: 'run-ended',
    itemKey: 'issue-43',
    status: 'completed',
    finishedAt: '2026-09-01T10:05:00.000Z',
  };

  for (const view of ['cards', 'rows'] as const)
    test(`names its item and why it started, running or ended, in ${view}`, () => {
      const text = feed([onItem, noItem, ended], view);

      expect(text).toContain('issue-42');
      expect(text).toContain('issue-43');
      // The running run on an item, the one on none, and the ended run.
      expect(text.split(LABEL)).toHaveLength(4);
    });

  for (const view of ['cards', 'rows'] as const)
    test(`a titled run names its recorded item key and what it followed, in ${view}`, () => {
      // The title's reference (#7) is not the key, so the key cannot come from the title.
      const titled: Run = {
        ...titledRun,
        id: 'run-titled',
        itemKey: 'acme/web#138',
        itemTitle: '#7 Version history',
        userMessage: '',
        startOrigin: {
          bindingId: 'after-plan',
          cause: { kind: 'run_ended', runId: '1a2b3c4d-ffff', sourceInstanceId: 'after-plan' },
          text: 'served wording for after-plan',
        },
      };
      const document = new Window().document;
      document.body.innerHTML = renderToStaticMarkup(
        <MemoryRouter>
          <RunsFeed
            runs={[titled]}
            waiting={[]}
            refused={[]}
            showProject={false}
            draftProject={null}
            selectedRunId={null}
            recentLabel="Recent"
            view={view}
            expanded={false}
            notice={null}
            keep={() => undefined}
          />
        </MemoryRouter>
      );
      expect(document.body.textContent).toContain('Version history');
      expect(document.querySelector('[data-start-origin-key]')?.textContent).toBe('acme/web#138');
      expect(document.querySelector('[data-start-origin]')?.textContent).toBe(
        'served wording for after-plan'
      );
    });

  for (const view of ['cards', 'rows'] as const)
    test(`a run with a message shows the message, not why it started, in ${view}`, () => {
      const text = feed([{ ...noItem, userMessage: 'Implement the change' }], view);

      expect(text).toContain('Implement the change');
      expect(text).not.toContain(LABEL);
    });
});
