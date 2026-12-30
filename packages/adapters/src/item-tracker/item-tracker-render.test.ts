import { expect, test } from 'bun:test';
import type { StoredItemAsk } from '@archon/workflows/schemas/item-ask';
import type { ItemRuling } from '@archon/workflows/schemas/item-ruling';
import type { RunAttention } from '@archon/workflows/schemas/run-attention';
import {
  renderAsk,
  renderItemStatus,
  renderQuestion,
  renderResult,
  renderRuling,
  type StatusRun,
} from './item-tracker-render';

const at = '2026-12-03T00:00:00.000Z';
const act = { at, via: 'cli' as const, by: null, byProof: null, fromRun: null };
const withoutSeparators = (text: string): string => text.replaceAll('\u200b', '');

const ask: StoredItemAsk = {
  id: 'ask-1',
  itemId: 'item-1',
  runId: 'run-1',
  workflowName: 'plan',
  position: 0,
  openedAt: at,
  closed: null,
  ask: {
    question: 'Ping @reviewer about this?',
    context: 'The owner is @types/node in dev@example.com.',
    options: [
      { id: 'keep', does: 'Ask @reviewer.', cost: 'Pings @maintainer.' },
      { id: 'drop', does: 'Ask nobody.', cost: 'None.' },
    ],
    recommendation: { option: 'keep', why: '@reviewer knows the history.' },
    artifacts: [],
  },
};

const wait = {
  kind: 'attention',
  runId: 'run-1',
  nodeId: 'choose',
  message: 'Ask @reviewer which base to use.',
  occurrence: 'pause-1',
  ref: 'run-1:pause-1',
  form: 'select',
  options: [
    { id: 'dev', does: 'Ping @reviewer.' },
    { id: 'main', does: 'Ask nobody.' },
  ],
} satisfies RunAttention;

const ruling: ItemRuling = {
  kind: 'ruling',
  id: 'ruling-1',
  text: 'Ship it; ask @reviewer first.',
  ...act,
  withdrawn: null,
};

const statusRun: StatusRun = {
  workflow_name: 'plan @reviewer',
  status: 'completed',
  outcome: 'succeeded',
  completed_outcome: null,
  metadata: {},
};

test('question, ask and ruling free text cannot form a mention', () => {
  for (const body of [
    renderQuestion({ id: 'run-1', workflow_name: 'plan' }, wait).body,
    renderAsk(ask).body,
    renderRuling(ruling).body,
    renderItemStatus([statusRun], 0, undefined, false),
  ]) {
    // Every @ is followed by the invisible separator, including package names and emails.
    expect(body).not.toMatch(/@(?!\u200b)/);
    // Removing the separator changes no visible character of the author's text.
    expect(withoutSeparators(body)).toContain('@');
  }
});

test('the rendered free text reads as written after removing the separator', () => {
  expect(
    withoutSeparators(renderQuestion({ id: 'run-1', workflow_name: 'plan' }, wait).body)
  ).toContain('Ask @reviewer which base to use.');
  const askBody = withoutSeparators(renderAsk(ask).body);
  expect(askBody).toContain('Ping @reviewer about this?');
  expect(askBody).toContain('The owner is @types/node in dev@example.com.');
  expect(askBody).toContain('- `keep`: Ask @reviewer. Cost: Pings @maintainer.');
  expect(askBody).toContain('Recommended: `keep`. @reviewer knows the history.');
  expect(withoutSeparators(renderRuling(ruling).body)).toContain('Ship it; ask @reviewer first.');
  expect(withoutSeparators(renderItemStatus([statusRun], 0, undefined, false))).toContain(
    'plan @reviewer'
  );
});

test('an ask whose workflow closed `other` offers no answer in own words, and still a withdrawal', () => {
  expect(renderAsk(ask).body).toContain('--choose other');
  const { body } = renderAsk({ ...ask, ask: { ...ask.ask, other: false } });
  expect(body).not.toContain('--choose other');
  expect(body).toContain('archon workflow answer --ref ask:ask-1 --choose <option>');
  expect(body).toContain('archon workflow withdraw --ref ask:ask-1');
});

test.each([
  ['prose', 'Ask @reviewer on Monday.\r\nPing @maintainer after.'],
  ['inline code', 'Run `npm install @scope/pkg` and ask @reviewer.'],
])('every @ is separated without a Markdown exception: %s', (_name, context) => {
  const rendered = renderAsk({ ...ask, ask: { ...ask.ask, context } });
  const quoted = rendered.body
    .split('\n')
    .filter(textLine => textLine.startsWith('> '))
    .map(textLine => textLine.slice(2))
    .join('\n');
  expect(quoted).not.toMatch(/@(?!\u200b)/);
  expect(withoutSeparators(quoted)).toBe(context.replaceAll('\r\n', '\n'));
});

test('an outcome that names an account is separated in both outputs', () => {
  const outcomeRun: StatusRun = {
    ...statusRun,
    workflow_name: 'plan',
    outcome: null,
    completed_outcome: '@reviewer',
  };
  expect(renderItemStatus([outcomeRun], 0, undefined, false)).toContain('@\u200breviewer');
  expect(renderResult({ ...outcomeRun, id: 'run-1' }, undefined, false).body).toContain(
    '`@\u200breviewer`'
  );
});

test('a structured workflow name keeps its bytes in question and result headings', () => {
  const named = '@scope/build';
  expect(renderQuestion({ id: 'run-1', workflow_name: named }, wait).body).toContain(
    `\`${named}\``
  );
  expect(
    renderResult(
      {
        id: 'run-1',
        workflow_name: named,
        status: 'failed',
        outcome: null,
        completed_outcome: null,
        metadata: {},
      },
      undefined,
      false
    ).body
  ).toContain(`\`${named}\``);
});
