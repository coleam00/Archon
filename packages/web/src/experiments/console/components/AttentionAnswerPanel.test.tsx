import { afterAll, expect, jest, test } from 'bun:test';
import { Window } from 'happy-dom';
import { act, Children, isValidElement, type ReactElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router';
import { AttentionAnswerForm, AttentionAnswerPanel } from './AttentionAnswerPanel';
import { RunActionBar } from './RunActionBar';
import { type Run, type RunsAttention, toAttentionRun } from '../primitives/run';
import { attentionRun } from '../primitives/run.test-fixtures';
import { invalidate, set } from '../store/cache';
import { K } from '../store/keys';

// A DOM for the tests that mount the panel; restored after this file.
const dom = new Window({ url: 'http://localhost' });
const globals = { window: dom, document: dom.document, IS_REACT_ACT_ENVIRONMENT: true };
const descriptors = new Map(
  Object.keys(globals).map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)])
);
for (const [key, value] of Object.entries(globals)) {
  Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
}
const { createRoot } = await import('react-dom/client');
// React tracks a text box's value through the prototype setter, so typing goes through it.
const setTextAreaValue = Object.getOwnPropertyDescriptor(
  dom.HTMLTextAreaElement.prototype,
  'value'
)?.set;

afterAll(async () => {
  await dom.happyDOM.close();
  for (const [key, descriptor] of descriptors) {
    if (descriptor) Object.defineProperty(globalThis, key, descriptor);
    else Reflect.deleteProperty(globalThis, key);
  }
});

/** The click handler of the button labelled `label`, rendering function components on the way. */
function buttonClick(node: ReactNode, label: string): (() => void) | undefined {
  let click: (() => void) | undefined;
  Children.forEach(node, child => {
    if (!isValidElement<{ children?: ReactNode; onClick?: () => void }>(child)) return;
    if (child.type === 'button' && child.props.children === label) click = child.props.onClick;
    else if (typeof child.type === 'function')
      click ??= buttonClick((child.type as (props: unknown) => ReactNode)(child.props), label);
    else click ??= buttonClick(child.props.children, label);
  });
  return click;
}

const attention = {
  kind: 'attention',
  runId: 'ask-run',
  nodeId: 'ask',
  message: 'Which base?',
  occurrence: 'pause-1',
  ref: 'ask-run:pause-1',
  form: 'select',
  options: [{ id: 'use-main', label: 'Use main' }, { id: 'use-dev' }],
} as const satisfies NonNullable<Run['attention']>;
const run = toAttentionRun(
  attentionRun({
    id: 'ask-run',
    workflow_name: 'pick-base',
    codebase_id: null,
    status: 'paused',
    started_at: '2026-10-14T00:00:00.000Z',
    attention,
  })
);

/** The install's attention list as the console caches it, refusing what `answerRefusals` names. */
function attentionList(answerRefusals: RunsAttention['answerRefusals']): RunsAttention {
  return {
    askedAt: 0,
    runs: [run],
    stuck: [],
    asks: [],
    entries: [],
    answerRefusals,
    itemIds: new Set(),
    refs: new Set([attention.ref]),
    degraded: [],
  };
}

test('a select wait is answered with the chosen option by its ref, never resumed', async () => {
  let click: (() => void) | undefined;
  let resume: (() => void) | undefined;
  function Probe(): ReactElement | null {
    const panel = AttentionAnswerPanel({ run, attention });
    click = buttonClick(panel, 'Use main');
    resume = buttonClick(RunActionBar({ run }), 'Resume');
    return panel;
  }
  const html = renderToStaticMarkup(
    <MemoryRouter>
      <Probe />
    </MemoryRouter>
  );
  expect(html).toContain('use-dev');
  expect(resume).toBeUndefined();
  const originalFetch = globalThis.fetch;
  const requests: { path: string; body: unknown }[] = [];
  globalThis.fetch = Object.assign(
    async (input: RequestInfo | URL, init?: RequestInit) => {
      requests.push({
        path:
          typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url,
        body: JSON.parse(String(init?.body)),
      });
      return Response.json({ success: true });
    },
    { preconnect: originalFetch.preconnect }
  );
  try {
    click?.();
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(requests).toEqual([
      {
        path: '/api/attention/answer',
        body: { ref: 'ask-run:pause-1', choose: ['use-main'] },
      },
    ]);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("the reserved 'other' option cannot be chosen without text", () => {
  const html = renderToStaticMarkup(
    <AttentionAnswerPanel
      run={run}
      attention={{
        ...attention,
        other: true,
        options: [...attention.options, { id: 'other', label: 'Other' }],
      }}
    />
  );
  expect(html).toMatch(/<button[^>]*disabled=""[^>]*>Other<\/button>/);
  expect(html).not.toMatch(/<button[^>]*disabled=""[^>]*>Use main<\/button>/);
});

test('an ask that closed `other` shows only its declared options', () => {
  const html = renderToStaticMarkup(
    <AttentionAnswerForm
      fields={{ form: 'select', options: [{ id: 'send-back' }, { id: 'take-as-is' }] }}
      submit={async () => undefined}
    />
  );
  expect(html.match(/<button/g)).toHaveLength(2);
  expect(html).not.toMatch(/other/i);
});

test('a message wait can be answered only while its text has a non-blank character', async () => {
  const container = document.createElement('div');
  document.body.append(container);
  const root = createRoot(container);
  const message = { ...attention, form: 'message' as const, options: [] };
  const answerButton = (): HTMLButtonElement | undefined =>
    [...container.querySelectorAll('button')].find(button => button.textContent === 'Answer');
  const type = async (value: string): Promise<void> => {
    const box = container.querySelector('textarea');
    if (!box) throw new Error('Answer text box was not rendered');
    await act(async () => {
      setTextAreaValue?.call(box, value);
      box.dispatchEvent(new window.Event('input', { bubbles: true }));
    });
  };
  set(K.attention, attentionList({}));
  try {
    await act(async () => root.render(<AttentionAnswerPanel run={run} attention={message} />));
    expect(answerButton()?.disabled).toBe(true);
    await type('   ');
    expect(answerButton()?.disabled).toBe(true);
    await type('1, 3');
    expect(answerButton()?.disabled).toBe(false);
    await type('');
    expect(answerButton()?.disabled).toBe(true);
  } finally {
    await act(async () => root.unmount());
    container.remove();
    invalidate(K.attention);
  }
});

test('a wait another operator claimed shows why and no controls, until the claim is gone', async () => {
  const container = document.createElement('div');
  document.body.append(container);
  const root = createRoot(container);
  const originalFetch = globalThis.fetch;
  globalThis.fetch = Object.assign(
    async () => Response.json({ runs: [], items: [], answerRefusals: {}, lines: {} }),
    { preconnect: originalFetch.preconnect }
  );
  const reason = 'Held by night-agent until 12:00.';
  set(K.attention, attentionList({ [attention.ref]: reason }));
  jest.useFakeTimers();
  try {
    await act(async () => root.render(<AttentionAnswerPanel run={run} attention={attention} />));
    expect(container.textContent).toContain(reason);
    expect(container.querySelector('button, textarea')).toBeNull();

    await act(async () => {
      jest.advanceTimersByTime(30_000);
      jest.useRealTimers();
      await new Promise(resolve => setTimeout(resolve, 0));
    });
    expect(container.textContent).not.toContain(reason);
    expect(container.querySelectorAll('button')).toHaveLength(2);
  } finally {
    jest.useRealTimers();
    globalThis.fetch = originalFetch;
    await act(async () => root.unmount());
    container.remove();
    invalidate(K.attention);
  }
});

test('the recommendation and what each option does are shown before the choices', () => {
  const recommended = {
    ...attention,
    options: [
      { id: 'use-main', label: 'Use main', does: 'Rebases the branch onto main.' },
      { id: 'use-dev' },
    ],
    recommendation: { option: 'use-main', why: 'Main has the fix.', confidence: 'medium' },
  } as const satisfies NonNullable<Run['attention']>;
  const html = renderToStaticMarkup(
    <AttentionAnswerPanel run={{ ...run, attention: recommended }} attention={recommended} />
  );
  expect(html).toContain('Recommended: Use main');
  expect(html).toContain('(medium confidence)');
  expect(html).toContain('Main has the fix.');
  expect(html).toContain('Rebases the branch onto main.');
  expect(html).toContain('Use main (recommended)');
});

test('a file the question names opens beside the answer buttons, and only when asked', async () => {
  const pointer = { type: 'archon_artifact', run_id: 'ask-run' } as const;
  const container = document.createElement('div');
  document.body.append(container);
  const root = createRoot(container);
  const originalFetch = globalThis.fetch;
  const reads: string[] = [];
  globalThis.fetch = Object.assign(
    async (input: Parameters<typeof fetch>[0]) => {
      const url = input instanceof Request ? input.url : String(input);
      reads.push(url);
      return new Response(url.endsWith('/page.html') ? '<h1>Page</h1>' : '# The plan', {
        headers: { 'Content-Type': 'text/plain; charset=utf-8' },
      });
    },
    { preconnect: originalFetch.preconnect }
  );
  const button = (text: string): HTMLButtonElement | undefined =>
    [...container.querySelectorAll('button')].find(({ textContent }) => textContent.includes(text));
  const open = async (path: string): Promise<void> => {
    await act(async () => {
      button(path)?.click();
      await new Promise(resolve => setTimeout(resolve, 0));
    });
  };
  try {
    await act(async () =>
      root.render(
        <AttentionAnswerForm
          fields={{
            form: 'select',
            options: attention.options,
            artifacts: [
              { ...pointer, path: 'plan.md' },
              { ...pointer, path: 'page.html' },
              { ...pointer, path: 'gone.md', unavailable: 'missing' },
            ],
          }}
          submit={async () => undefined}
        />
      )
    );
    expect(reads).toEqual([]);
    expect(container.textContent).toContain('gone.md');
    expect(button('gone.md')).toBeUndefined();

    await open('plan.md');
    expect(reads).toHaveLength(1);
    expect(reads[0]).toEndWith('/api/artifacts/ask-run/plan.md');
    expect(container.querySelector('h1')?.textContent).toBe('The plan');
    expect(button('Use main')).toBeDefined();

    await open('page.html');
    expect(container.querySelector('h1')).toBeNull();
    expect(container.querySelector('pre')?.textContent).toBe('<h1>Page</h1>');
  } finally {
    globalThis.fetch = originalFetch;
    await act(async () => root.unmount());
    container.remove();
  }
});
