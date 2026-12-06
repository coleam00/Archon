import { expect, test } from 'bun:test';
import { Children, isValidElement, type ReactElement, type ReactNode } from 'react';
import { Window } from 'happy-dom';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router';
import { RunActionBar } from './RunActionBar';
import { PendingInputBanner } from './PendingInputBanner';
import { NO_ITEM_ASKS } from './ItemAsksSection';
import { toRun } from '../primitives/run';

function buttonClick(node: ReactNode, label: string): (() => void) | undefined {
  let click: (() => void) | undefined;
  Children.forEach(node, child => {
    if (!isValidElement<{ children?: ReactNode; onClick?: () => void }>(child)) return;
    if (child.type === 'button' && child.props.children === label) click = child.props.onClick;
    else if (typeof child.type === 'function' && child.props.onClick !== undefined) {
      const props = child.props;
      const button = child.type as (buttonProps: typeof props) => ReactNode;
      click ??= buttonClick(button(props), label);
    } else click ??= buttonClick(child.props.children, label);
  });
  return click;
}

test('the attention banner Resume action dispatches one resume request and no gate decision', async () => {
  const run = toRun({
    id: 'needs-resume',
    workflow_name: 'rotate',
    codebase_id: null,
    status: 'paused',
    started_at: '2026-10-12T00:00:00.000Z',
    attention: {
      kind: 'attention',
      runId: 'needs-resume',
      nodeId: 'hold',
      message: 'Rotate then resume',
      occurrence: 'legacy:hold',
      form: 'message',
      options: [],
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
      <PendingInputBanner
        runs={[run]}
        showProject={false}
        onDismiss={() => undefined}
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
    expect(requests).toEqual([{ path: '/api/workflows/runs/needs-resume/resume', method: 'POST' }]);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('a provider-limit wait in the banner shows its reset, Resume and Abandon, and no gate controls', () => {
  const resumeAt = '2026-10-12T05:00:00.000Z';
  const run = toRun({
    id: 'limited',
    workflow_name: 'rotate',
    codebase_id: null,
    status: 'paused',
    started_at: '2026-10-12T00:00:00.000Z',
    attention: { kind: 'usage_limit', runId: 'limited', nodeId: 'implement', resumeAt },
  });
  const html = renderToStaticMarkup(
    <MemoryRouter>
      <PendingInputBanner
        runs={[run]}
        showProject={false}
        onDismiss={() => undefined}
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

test('a run queued for its resource in the banner says so and offers Abandon, not Resume or gate controls', () => {
  const since = '2026-10-12T04:00:00.000Z';
  const run = toRun({
    id: 'queued',
    workflow_name: 'rotate',
    codebase_id: null,
    status: 'paused',
    started_at: '2026-10-12T00:00:00.000Z',
    attention: { kind: 'capacity_wait', runId: 'queued', resource: 'deploy', since },
  });
  const html = renderToStaticMarkup(
    <MemoryRouter>
      <PendingInputBanner
        runs={[run]}
        showProject={false}
        onDismiss={() => undefined}
        itemAsks={NO_ITEM_ASKS}
      />
    </MemoryRouter>
  );
  expect(html).toContain('Queued for');
  expect(html).toContain('deploy');
  expect(html).toContain(new Date(since).toLocaleString());
  expect(html).toContain('Abandon');
  expect(html).not.toContain('>Resume<');
  expect(html).not.toContain('Approve');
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
      expect(requests).toEqual(
        confirmed ? [{ path: '/api/workflows/runs/abandon-run/abandon', method: 'POST' }] : []
      );
    } finally {
      globalThis.fetch = originalFetch;
      globalThis.confirm = originalConfirm;
    }
  }
);

test('a run that failed at launch offers Re-run and no Resume', () => {
  const run = toRun({
    id: 'never-launched',
    workflow_name: 'implement',
    codebase_id: 'project-1',
    status: 'failed',
    started_at: '2026-10-12T00:00:00.000Z',
    metadata: { stop_reason: { reason: 'launch_failed' } },
  });
  const html = renderToStaticMarkup(
    <MemoryRouter>
      <RunActionBar run={run} />
    </MemoryRouter>
  );
  expect(html).not.toContain('Resume');
  expect(html).toContain('Re-run');
});

test('a run ended by its own cancel node, with no project to re-run in, says the workflow ended it', () => {
  const run = toRun({
    id: 'ended-by-node',
    workflow_name: 'implement',
    codebase_id: null,
    status: 'cancelled',
    started_at: '2026-10-12T00:00:00.000Z',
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
