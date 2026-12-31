import { expect, test } from 'bun:test';
import { Window } from 'happy-dom';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router';
import { toRun } from '../primitives/run';
import { detailFixture } from '../primitives/run.test-fixtures';
import { RecentRunRow } from './RecentRunRow';

/**
 * The text of the element rendered just before the workflow name, where the row puts its item
 * key; null when there is no such element.
 */
function beforeWorkflowName(itemKey: string | null): string | null {
  const run = toRun({ ...detailFixture.run, item_key: itemKey });
  const document = new Window().document;
  document.body.innerHTML = renderToStaticMarkup(
    <MemoryRouter>
      <RecentRunRow run={run} />
    </MemoryRouter>
  );
  const name = [...document.body.querySelectorAll('span')].find(
    span => span.childElementCount === 0 && span.textContent === detailFixture.run.workflow_name
  );
  if (name === undefined) throw new Error('row rendered no workflow name');
  const before = name.previousElementSibling;
  return before === null ? null : before.textContent;
}

test('a run on an item shows its whole key, however long', () => {
  const long = `owner/${'r'.repeat(120)}#1`;
  expect(beforeWorkflowName(long)).toBe(long);
});

test('a run on no item shows nothing in its place', () => {
  expect(beforeWorkflowName(null)).toBeNull();
});

test('a run ended by its own cancel node says so and shows the first line of its reason', () => {
  const run = toRun({
    ...detailFixture.run,
    status: 'cancelled',
    outcome: null,
    completed_outcome: null,
    metadata: {
      cancelled_by_node: { node_id: 'stop', reason: 'nothing to ship\nthe plan is empty' },
    },
  });
  const document = new Window().document;
  document.body.innerHTML = renderToStaticMarkup(
    <MemoryRouter>
      <RecentRunRow run={run} />
    </MemoryRouter>
  );
  const texts = [...document.body.querySelectorAll('span')].map(span => span.textContent);
  expect(texts).toContain('Ended by the workflow');
  expect(texts).not.toContain('Cancelled');
  const reason = [...document.body.querySelectorAll('span')].find(
    span => span.textContent === 'nothing to ship'
  );
  expect(reason?.getAttribute('title')).toBe('nothing to ship\nthe plan is empty');
  expect(document.body.textContent).not.toContain('the plan is empty');
});

test.each([
  { status: 'completed', label: 'Completed' },
  { status: 'failed', label: 'Failed' },
  { status: 'cancelled', label: 'Cancelled' },
] as const)('the row of an ordinary $status run says $label', ({ status, label }) => {
  const run = toRun({ ...detailFixture.run, status, outcome: null, completed_outcome: null });
  const document = new Window().document;
  document.body.innerHTML = renderToStaticMarkup(
    <MemoryRouter>
      <RecentRunRow run={run} />
    </MemoryRouter>
  );
  const texts = [...document.body.querySelectorAll('span')].map(span => span.textContent);
  expect(texts).toContain(label);
});

/** The row for a run with `message` and `start_origin`, on item `itemKey`. */
function rowOf(
  message: string,
  startOrigin: Parameters<typeof toRun>[0]['start_origin'],
  itemKey: string | null = null
): Window['document'] {
  const run = toRun({
    ...detailFixture.run,
    user_message: message,
    start_origin: startOrigin,
    item_key: itemKey,
  });
  const document = new Window().document;
  document.body.innerHTML = renderToStaticMarkup(
    <MemoryRouter>
      <RecentRunRow run={run} />
    </MemoryRouter>
  );
  return document;
}

const LANE = {
  bindingId: 'wiz-lane-research',
  cause: { kind: 'receipt', receiptId: 'r-1', sourceInstanceId: 'wiz-lane-research' },
  // Not what the binding and cause would word: the row must show the served text verbatim.
  text: 'served wording for wiz-lane-research',
} as const;

test('a run a binding started with no message names its item and shows the served wording', () => {
  const rows = Array.from({ length: 9 }, (_, n) => rowOf('', LANE, `acme/web#${String(n + 1)}`));
  expect(new Set(rows.map(row => row.body.textContent)).size).toBe(9);
  for (const [n, row] of rows.entries()) {
    expect(row.body.textContent).toContain(`acme/web#${String(n + 1)}`);
    const origin = row.querySelector(`span[title="${LANE.text}"]`);
    expect(origin?.textContent).toBe(LANE.text);
  }
});

test('a run with a message shows the message, not why it started', () => {
  for (const origin of [LANE, null]) {
    const row = rowOf('Fix the login redirect', origin).body.textContent ?? '';
    expect(row).toContain('Fix the login redirect');
    expect(row).not.toContain(LANE.text);
  }
});
