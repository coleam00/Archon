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
    expect(html).toContain('>Structured workflow output</h2>');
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

  test("keeps authored returns when the item's live attention is empty", () => {
    const record = terminalRecord({
      availability: 'available',
      node_id: 'plan',
      value: {
        open_questions: ['Answered later'],
        open_waits: [{ event: 'historical-wait' }],
      },
    });
    const html = renderToStaticMarkup(
      <RunReturnDetails terminalRecord={record} currentItem={noCurrentWork} />
    );
    expect(html).toContain('Answered later');
    expect(html).toContain('historical-wait');
    expect(html).toContain('>Structured workflow output</h2>');
    expect(html).not.toContain('Live item attention');
  });

  test("renders the item's live attention separately from authored returns", () => {
    const record = terminalRecord({
      availability: 'available',
      node_id: 'plan',
      value: {
        open_questions: ['Answered later'],
        open_waits: [{ event: 'historical-wait' }],
      },
    });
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
        {
          event: 'dev-green',
          about: { branch: 'dev' },
          workflow: 'land',
          deadline: '2026-11-02T00:00:00.000Z',
          overdue: true,
        },
      ],
    } as NonNullable<Run['currentItem']>;
    const html = renderToStaticMarkup(
      <RunReturnDetails terminalRecord={record} currentItem={currentItem} />
    );
    expect(html).toContain('Still needs an answer');
    expect(html).toContain('still-open');
    expect(html).toContain('branch dev');
    expect(html).toContain('>Structured workflow output</h2>');
    expect(html).toContain('>Live item attention</h2>');
    expect(html.indexOf('>Structured workflow output</h2>')).toBeLessThan(
      html.indexOf('>Live item attention</h2>')
    );
    expect(html).toContain('Answered later');
    expect(html).toContain('historical-wait');
    expect(html.indexOf('Answered later')).toBeLessThan(html.indexOf('Still needs an answer'));
    expect(html).toContain('>live_open_questions<');
    expect(html).toContain('>live_open_waits<');
    expect(html.match(/>open_questions</g)).toHaveLength(1);
    expect(html.match(/>open_waits</g)).toHaveLength(1);
  });

  test('renders authored fields beside a live item read', () => {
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
    expect(html).toContain('Answered later');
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
