import { expect, test } from 'bun:test';
import { Children, isValidElement, type ReactElement, type ReactNode } from 'react';
import { Window } from 'happy-dom';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router';
import { RunActionBar } from './RunActionBar';
import { PendingInputList } from './PendingInputList';
import { NO_ITEM_ASKS } from './ItemAsksSection';
import { toRun } from '../primitives/run';

function buttonClick(node: ReactNode, label: string): (() => void) | undefined {
  let click: (() => void) | undefined;
  Children.forEach(node, child => {
    if (
      !isValidElement<{
        children?: ReactNode;
        onClick?: (event: { stopPropagation: () => void }) => void;
      }>(child)
    )
      return;
    if (child.type === 'button' && child.props.children === label) {
      const { onClick } = child.props;
      // A button inside a run card stops its click there; the press passes what it calls.
      click =
        onClick === undefined ? undefined : () => onClick({ stopPropagation: () => undefined });
    } else if (typeof child.type === 'function' && child.props.onClick !== undefined) {
      const props = child.props;
      const button = child.type as (buttonProps: typeof props) => ReactNode;
      click ??= buttonClick(button(props), label);
    } else click ??= buttonClick(child.props.children, label);
  });
  return click;
}

test('the Resume action on a provider-limit card dispatches one resume request', async () => {
  const run = toRun({
    id: 'needs-resume',
    workflow_name: 'rotate',
    codebase_id: null,
    status: 'paused',
    started_at: '2026-10-12T00:00:00.000Z',
    operator_actions: { pause: false },
    attention: {
      kind: 'usage_limit',
      runId: 'needs-resume',
      nodeId: 'hold',
      resumeAt: '2026-10-12T05:00:00.000Z',
    },
  });
  let click: (() => void) | undefined;
  function Probe(): ReactElement | null {
    const element = RunActionBar({ run });
    click = buttonClick(element, 'Resume');
    return element;
  }
  const html = renderToStaticMarkup(
    <MemoryRouter>
      <PendingInputList
        waiting={{ runs: [run], stuck: [], entries: [] }}
        showProject={false}
        keep={() => undefined}
        itemAsks={NO_ITEM_ASKS}
      />
      <Probe />
    </MemoryRouter>
  );
  expect(html).toContain('data-pending-run-id="needs-resume"');
  expect(click).toBeDefined();
  const originalFetch = globalThis.fetch;
  const requests: { path: string; method: string | undefined }[] = [];
  globalThis.fetch = Object.assign(
    async (input: RequestInfo | URL, init?: RequestInit) => {
      requests.push({
        path:
          typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url,
        method: init?.method,
      });
      return Response.json({ success: true });
    },
    { preconnect: originalFetch.preconnect }
  );
  try {
    click?.();
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(requests).toEqual([{ path: '/api/run/resume', method: 'POST' }]);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('a provider-limit wait in the list shows its reset, Resume and Abandon, and no gate controls', () => {
  const resumeAt = '2026-10-12T05:00:00.000Z';
  const run = toRun({
    id: 'limited',
    workflow_name: 'rotate',
    codebase_id: null,
    status: 'paused',
    started_at: '2026-10-12T00:00:00.000Z',
    operator_actions: { pause: false },
    attention: { kind: 'usage_limit', runId: 'limited', nodeId: 'implement', resumeAt },
  });
  const html = renderToStaticMarkup(
    <MemoryRouter>
      <PendingInputList
        waiting={{ runs: [run], stuck: [], entries: [] }}
        showProject={false}
        keep={() => undefined}
        itemAsks={NO_ITEM_ASKS}
      />
    </MemoryRouter>
  );
  expect(html).toContain('implement');
  expect(html).toContain(new Date(resumeAt).toLocaleString());
  expect(html).toContain('Abandon');
  expect(html).toContain('Resume');
  expect(html).not.toContain('Continue');
});

test.each([
  ['unreachable', true],
  ['unknown', false],
  ['reachable', false],
] as const)('a running run whose owner is %s offers Abandon: %s', (observation, offered) => {
  const run = toRun({
    id: 'orphan',
    workflow_name: 'implement',
    codebase_id: null,
    status: 'running',
    started_at: '2026-10-12T00:00:00.000Z',
    operator_actions: { pause: false },
    owner_observation: observation,
  });
  const html = renderToStaticMarkup(
    <MemoryRouter>
      <RunActionBar run={run} />
    </MemoryRouter>
  );
  expect(html.includes('Abandon')).toBe(offered);
  expect(html).toContain('Cancel');
});

test.each([
  ['running', true],
  ['failed', true],
  ['paused', true],
  ['failed', false],
] as const)(
  'Abandon on a %s run sends one abandon request only when confirmed (%s)',
  async (status, confirmed) => {
    const run = toRun({
      id: 'abandon-run',
      workflow_name: 'implement',
      codebase_id: null,
      status,
      started_at: '2026-10-12T00:00:00.000Z',
      operator_actions: { pause: false },
      owner_observation: 'unreachable',
      ...(status === 'paused'
        ? {
            attention: {
              kind: 'usage_limit',
              runId: 'abandon-run',
              nodeId: 'implement',
              resumeAt: '2026-10-12T05:00:00.000Z',
            },
          }
        : {}),
    });
    let click: (() => void) | undefined;
    function Probe(): ReactElement | null {
      const element = RunActionBar({ run });
      click = buttonClick(element, 'Abandon');
      return element;
    }
    renderToStaticMarkup(
      <MemoryRouter>
        <Probe />
      </MemoryRouter>
    );
    expect(click).toBeDefined();
    const originalFetch = globalThis.fetch;
    const originalConfirm = globalThis.confirm;
    globalThis.confirm = () => confirmed;
    const requests: { path: string; method: string | undefined }[] = [];
    globalThis.fetch = Object.assign(
      async (input: RequestInfo | URL, init?: RequestInit) => {
        requests.push({
          path:
            typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url,
          method: init?.method,
        });
        return Response.json({ success: true });
      },
      { preconnect: originalFetch.preconnect }
    );
    try {
      click?.();
      await new Promise(resolve => setTimeout(resolve, 0));
      expect(requests).toEqual(confirmed ? [{ path: '/api/run/abandon', method: 'POST' }] : []);
    } finally {
      globalThis.fetch = originalFetch;
      globalThis.confirm = originalConfirm;
    }
  }
);

// The server derives `resume_refusal` from the run's record by the rule the resume route reads.
test.each([
  ['refuses a resume', 'source_unavailable', false],
  ['refuses a resume', 'no_checkout', false],
  ['allows a resume', null, true],
] as const)(
  'a failed run whose record %s (%s) offers Re-run, and Resume only when allowed',
  (_, refusal, resume) => {
    const run = toRun({
      id: 'failed-run',
      workflow_name: 'implement',
      codebase_id: 'project-1',
      status: 'failed',
      started_at: '2026-10-12T00:00:00.000Z',
      operator_actions: { pause: false },
      resume_refusal: refusal,
    });
    const html = renderToStaticMarkup(
      <MemoryRouter>
        <RunActionBar run={run} />
      </MemoryRouter>
    );
    expect(html.includes('>Resume<')).toBe(resume);
    expect(html).toContain('Re-run');
  }
);

test('a run ended by its own cancel node, with no project to re-run in, says the workflow ended it', () => {
  const run = toRun({
    id: 'ended-by-node',
    workflow_name: 'implement',
    codebase_id: null,
    status: 'cancelled',
    started_at: '2026-10-12T00:00:00.000Z',
    operator_actions: { pause: false },
    metadata: { cancelled_by_node: { node_id: 'stop', reason: 'nothing to ship' } },
  });
  const document = new Window().document;
  document.body.innerHTML = renderToStaticMarkup(
    <MemoryRouter>
      <RunActionBar run={run} />
    </MemoryRouter>
  );
  expect(document.body.textContent).toContain(
    'This run was ended by the workflow. Choose a project to start a new run.'
  );
});

test('a running root run still offers Pause', () => {
  const run = toRun({
    id: 'root-run',
    workflow_name: 'implement',
    codebase_id: null,
    status: 'running',
    started_at: '2026-12-14T10:00:00.000Z',
    operator_actions: { pause: true },
  });
  const document = new Window().document;
  document.body.innerHTML = renderToStaticMarkup(
    <MemoryRouter>
      <RunActionBar run={run} />
    </MemoryRouter>
  );
  const labels = [...document.body.querySelectorAll('button')].map(button => button.textContent);
  expect(labels).toContain('Pause');
});

test.each([
  { parent: '4f035b1e-1111-4111-8111-111111111111', rootProject: null },
  { parent: 'intermediate-run', rootProject: 'root project' },
])('a running sub-run with parent $parent links to the root run', ({ parent, rootProject }) => {
  const root = '4f035b1e-1111-4111-8111-111111111111';
  const run = toRun({
    id: 'sub-run',
    workflow_name: 'implement',
    codebase_id: null,
    status: 'running',
    started_at: '2026-12-14T10:00:00.000Z',
    parent_run_id: parent,
    operator_actions: { pause: false },
    root_run: { id: root, codebase_id: rootProject },
  });
  const document = new Window().document;
  document.body.innerHTML = renderToStaticMarkup(
    <MemoryRouter>
      <RunActionBar run={run} />
    </MemoryRouter>
  );
  const labels = [...document.body.querySelectorAll('button')].map(button => button.textContent);
  expect(labels).not.toContain('Pause');
  expect(labels).toContain('Cancel');
  const link = document.body.querySelector('a');
  expect(link?.getAttribute('href')).toBe(
    rootProject ? `/console/p/root%20project/r/${root}` : `/console/r/${root}`
  );
  expect(link?.getAttribute('title')).toBe(root);
  expect(link?.textContent).toBe('Open root run 4f035b1e');
  expect(document.body.textContent).toContain('Check the root run for available actions');
});

test('a sub-run labels the immediate parent when the root is unavailable', () => {
  const run = toRun({
    id: 'sub-run',
    workflow_name: 'implement',
    codebase_id: null,
    status: 'running',
    started_at: '2026-12-14T10:00:00.000Z',
    parent_run_id: 'intermediate-run',
    operator_actions: { pause: false },
    root_run: null,
  });
  const document = new Window().document;
  document.body.innerHTML = renderToStaticMarkup(
    <MemoryRouter>
      <RunActionBar run={run} />
    </MemoryRouter>
  );
  const link = document.body.querySelector('a');
  expect(link?.getAttribute('href')).toBe('/console/r/intermediate-run');
  expect(link?.textContent).toMatch(/^Open parent run /);
});

test('honours server-owned Pause availability', () => {
  const run = toRun({
    id: 'sub-run',
    workflow_name: 'implement',
    codebase_id: null,
    status: 'running',
    started_at: '2026-12-14T10:00:00.000Z',
    parent_run_id: 'parent-run',
    operator_actions: { pause: true },
  });
  const document = new Window().document;
  document.body.innerHTML = renderToStaticMarkup(
    <MemoryRouter>
      <RunActionBar run={run} />
    </MemoryRouter>
  );
  expect([...document.body.querySelectorAll('button')].map(button => button.textContent)).toContain(
    'Pause'
  );
  expect(document.body.querySelector('a')).toBeNull();
});
