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
const act = { at, via: 'cli' as const, by: null, fromRun: null };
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
    renderQuestion({ id: 'run-1', workflow_name: 'plan', metadata: {} }, wait).body,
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
    withoutSeparators(
      renderQuestion({ id: 'run-1', workflow_name: 'plan', metadata: {} }, wait).body
    )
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

test('a code span stays runnable while the prose around it cannot mention', () => {
  const withCommand: StoredItemAsk = {
    ...ask,
    ask: {
      ...ask.ask,
      question: 'Run `npm install @scope/pkg` and ask @reviewer.',
    },
  };
  const body = renderAsk(withCommand).body;
  expect(body).toContain('`npm install @scope/pkg`');
  expect(body).toContain('@\u200breviewer');
});

test('an unclosed code span does not leave the rest of the text able to mention', () => {
  const unclosed: StoredItemAsk = {
    ...ask,
    ask: { ...ask.ask, question: 'An open `tick and ask @unclosed-mention.' },
  };
  expect(renderAsk(unclosed).body).toContain('@\u200bunclosed-mention');
});

test('a code span that crosses a paragraph break does not exempt a mention', () => {
  const acrossParagraphs: StoredItemAsk = {
    ...ask,
    ask: { ...ask.ask, context: '`start\n\n@paragraph-mention end`' },
  };
  expect(renderAsk(acrossParagraphs).body).toContain('> @\u200bparagraph-mention end');
});

test('a code span does not cross a CRLF paragraph break', () => {
  const acrossCrlf: StoredItemAsk = {
    ...ask,
    ask: { ...ask.ask, context: '`start\r\n\r\n@crlf-mention end`' },
  };
  expect(renderAsk(acrossCrlf).body).toContain('@\u200bcrlf-mention');
});

test.each(['# Heading', '> ## Heading', '***', '- item'])(
  'a block line ends a code span, so a later mention is separated: %s',
  block => {
    const acrossBlock: StoredItemAsk = {
      ...ask,
      ask: { ...ask.ask, context: `\`start\n${block}\n@block-mention end\`` },
    };
    expect(renderAsk(acrossBlock).body).toContain('@\u200bblock-mention');
  }
);

test('a fenced code block keeps its bytes so a command stays runnable', () => {
  const fenced: StoredItemAsk = {
    ...ask,
    ask: {
      ...ask.ask,
      context: 'Run:\n\n~~~\nnpm install @scope/pkg\n~~~\n\nThen ask @reviewer.',
    },
  };
  const body = renderAsk(fenced).body;
  expect(body).toContain('> npm install @scope/pkg');
  expect(body).toContain('@\u200breviewer');
});

test('a link destination keeps its bytes while its text cannot mention', () => {
  const link: StoredItemAsk = {
    ...ask,
    ask: {
      ...ask.ask,
      context: 'See [@scope/pkg](https://www.npmjs.com/package/@scope/pkg).',
    },
  };
  const body = renderAsk(link).body;
  expect(body).toContain('(https://www.npmjs.com/package/@scope/pkg)');
  expect(body).toContain('[@\u200bscope/pkg]');
});

test('a bare autolink keeps its bytes, so it still resolves', () => {
  const url: StoredItemAsk = {
    ...ask,
    ask: {
      ...ask.ask,
      context: 'See https://www.npmjs.com/package/@scope/pkg for details.',
    },
  };
  expect(renderAsk(url).body).toContain('https://www.npmjs.com/package/@scope/pkg for details.');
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
  expect(renderQuestion({ id: 'run-1', workflow_name: named, metadata: {} }, wait).body).toContain(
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

test('an escaped backtick does not open a code span', () => {
  const escaped: StoredItemAsk = {
    ...ask,
    ask: { ...ask.ask, question: '\\` @escaped-opener `' },
  };
  expect(renderAsk(escaped).body).toContain('@\u200bescaped-opener');
});

test('a longer closing run does not close a shorter opening run', () => {
  const uneven: StoredItemAsk = {
    ...ask,
    ask: { ...ask.ask, question: '` @uneven-closer ``' },
  };
  expect(renderAsk(uneven).body).toContain('@\u200buneven-closer');
});

test('a backtick inside an autolink opens no code span', () => {
  const autolink: StoredItemAsk = {
    ...ask,
    ask: { ...ask.ask, context: '<https://example.com/`> @autolink-mention `' },
  };
  expect(renderAsk(autolink).body).toContain('@\u200bautolink-mention');
});

test('arbitrary angle-bracketed prose is not exempt from mention separation', () => {
  const prose: StoredItemAsk = {
    ...ask,
    ask: { ...ask.ask, question: '<x @angle-prose-mention>' },
  };
  expect(renderAsk(prose).body).toContain('@\u200bangle-prose-mention');
});
