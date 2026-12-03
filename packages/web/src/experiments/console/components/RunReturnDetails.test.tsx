import { describe, expect, test } from 'bun:test';
import { renderToStaticMarkup } from 'react-dom/server';
import { terminalRecord } from '../primitives/run.test-fixtures';
import type { Run } from '../primitives/run';
import { RunReturnDetails } from './RunReturnDetails';

const noCurrentWork = { questions: [], waits: [] } as NonNullable<Run['currentItem']>;

describe('RunReturnDetails', () => {
  test('renders non-string structured return fields in authored order without parsing prose', () => {
    const q1 = 'BLOCKING — Should migration backfill old rows? (Option A: yes, Option B: no)';
    const q2 = 'Keep the existing endpoint path or introduce /v2?';
    const q3 = 'Enable rate limiting by default?';
    const html = renderToStaticMarkup(
      <RunReturnDetails
        terminalRecord={terminalRecord({
          availability: 'available',
          node_id: 'plan',
          value: {
            ready: false,
            summary: 'Three open questions need operator input.',
            open_questions: [q1, q2, q3],
            report: { type: 'archon_artifact', run_id: 'run-1', path: 'plan.md' },
          },
        })}
      />
    );
    expect(html).toContain('open_questions');
    expect(html).toContain(q1);
    expect(html).toContain(q2);
    expect(html).toContain(q3);
    expect(html.indexOf(q1)).toBeLessThan(html.indexOf(q2));
    expect(html.indexOf(q2)).toBeLessThan(html.indexOf(q3));
    expect(html).not.toContain('archon_artifact');
  });

  test('renders nothing when terminal return has no structured non-string fields', () => {
    const emptyRecords = [
      undefined,
      null,
      terminalRecord({
        availability: 'available',
        node_id: 'plan',
        value: {
          ready: true,
          summary: 'Ready to implement.',
          open_questions: [],
        },
      }),
    ];
    for (const record of emptyRecords) {
      expect(renderToStaticMarkup(<RunReturnDetails terminalRecord={record} />)).toBe('');
    }
  });

  test("shows the item's live state instead of terminal history when a run is on an item", () => {
    const record = terminalRecord({
      availability: 'available',
      node_id: 'plan',
      value: {
        open_questions: ['Answered later'],
        open_waits: [{ event: 'historical-wait' }],
      },
    });
    // The item lists neither, so the return's question was answered and its wait met or
    // withdrawn: neither may read as still open.
    const settled = renderToStaticMarkup(
      <RunReturnDetails terminalRecord={record} currentItem={noCurrentWork} />
    );
    expect(settled).not.toContain('Answered later');
    expect(settled).not.toContain('historical-wait');

    const currentItem = {
      questions: [{ message: 'Still needs an answer' }],
      waits: [
        {
          event: 'still-open',
          about: 'the pull request',
          workflow: 'deliver',
          deadline: '2026-11-02T00:00:00.000Z',
          overdue: false,
        },
      ],
    } as NonNullable<Run['currentItem']>;
    const html = renderToStaticMarkup(
      <RunReturnDetails terminalRecord={record} currentItem={currentItem} />
    );
    expect(html).toContain('Still needs an answer');
    expect(html).toContain('still-open');
    expect(html).not.toContain('Answered later');
    expect(html).not.toContain('historical-wait');
  });

  test('keeps a historical field the live state has no channel for', () => {
    const record = terminalRecord({
      availability: 'available',
      node_id: 'plan',
      value: {
        findings: { count: 3 },
        open_questions: ['Answered later'],
      },
    });
    const html = renderToStaticMarkup(
      <RunReturnDetails
        terminalRecord={record}
        currentItem={{ questions: [], waits: [] } as NonNullable<Run['currentItem']>}
      />
    );
    expect(html).toContain('findings');
    expect(html).toContain('count');
    expect(html).not.toContain('Answered later');
  });

  test.each([undefined, null])(
    'preserves terminal questions and waits without an item: %s',
    item => {
      const html = renderToStaticMarkup(
        <RunReturnDetails
          terminalRecord={terminalRecord({
            availability: 'available',
            node_id: 'plan',
            value: {
              open_questions: ['Terminal question'],
              open_waits: [{ event: 'pr-merged' }],
            },
          })}
          currentItem={item}
        />
      );
      expect(html).toContain('Terminal question');
      expect(html).toContain('pr-merged');
    }
  );
});
