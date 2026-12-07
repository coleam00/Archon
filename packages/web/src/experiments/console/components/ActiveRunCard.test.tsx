import { describe, expect, test } from 'bun:test';
import { Window } from 'happy-dom';
import { Children, isValidElement, type ReactElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router';
import { toRun, type Run, type StuckRun } from '../primitives/run';
import { invalidate, set } from '../store/cache';
import { K } from '../store/keys';
import { ActiveRunRows } from './ActiveRunRows';
import { AbandonButton, ResumeButton } from './RunActionButtons';
import { ActiveRunCard } from './ActiveRunCard';
import { activeRuns, minutesAgo, progressOf, running, visible } from './run-views.test-fixtures';

const {
  bareRun,
  commandRun,
  keyOnlyRun,
  noItemRun,
  parallelRun,
  quietRun,
  startingRun,
  titledRun,
  unreportedRun,
} = activeRuns();

function render(run: Run, expanded = false): string {
  return renderToStaticMarkup(
    <MemoryRouter>
      <ActiveRunCard run={run} expanded={expanded} />
    </MemoryRouter>
  );
}

describe('a compact card', () => {
  test('leads with a titled item, its reference muted, and says where the run is on what', () => {
    const html = render(titledRun);

    expect(html).toContain('title="#42 Fix the parser"');
    expect(html).toMatch(/<span class="[^"]*text-text-tertiary[^"]*">#42<\/span> Fix the parser/);
    expect(visible(html)).toContain('Step 3 of 7 · implement');
    expect(html).toContain('>implement</b>');
    expect(visible(html)).toContain('archon-ship');
    expect(html.match(/>opus</g)).toHaveLength(1);
    expect(html).toContain('title="claude/opus ← large · high effort"');
    expect(html).toContain('active 4m ago');
    expect(html).toContain('aria-label="2 of 7 steps done"');
    expect(html).toContain('style="border-color:var(--border)"');
    expect(html).not.toContain('node');
  });

  test('shows a key-only item in mono, an item-less run its input, and a run with neither nothing', () => {
    expect(render(keyOnlyRun)).toMatch(
      /<span class="[^"]*font-mono[^"]*" title="issue-42">issue-42</
    );
    expect(render(noItemRun)).toContain('title="Implement the change"');

    // With neither, the text column opens straight on the workflow line: no item slot at all.
    expect(render({ ...noItemRun, userMessage: '' })).toContain(
      '<div class="min-w-0"><div class="mt-1.25'
    );
  });

  test('parallel steps on two models say how many run at once and chip each model once', () => {
    const html = render(parallelRun);

    expect(visible(html)).toContain('3 steps at once · code, tests, docs');
    expect(html.match(/>opus</g)).toHaveLength(1);
    expect(html.match(/>sonnet</g)).toHaveLength(1);
    expect(html).toContain(
      'title="claude/opus ← large · high effort, claude/sonnet ← large · high effort"'
    );

    const three = render({
      ...parallelRun,
      progress: progressOf({
        steps: [
          running('a', 'claude', 'opus'),
          running('b', 'codex', 'gpt-5.5'),
          running('c', 'claude', 'sonnet'),
        ],
      }),
    });
    expect(visible(three)).toContain('opusgpt-5.5+1');
    expect(three).not.toContain('>sonnet<');
  });

  test('a running shell command shows a shell-command chip and that it is running one', () => {
    const html = render(commandRun);

    expect(visible(html)).toContain('Step 3 of 4 · build');
    expect(html).toContain('>shell command<');
    expect(html).toContain('running a command');
    expect(html).not.toContain('quiet');
  });

  test('a quiet run is the only one drawn amber, and says for how long', () => {
    const html = render(quietRun);

    expect(html).toContain('quiet 13m');
    expect(html).not.toContain('active 13m ago');
    expect(html).toContain('border-color:color-mix(in oklch, var(--warning), transparent 50%)');
    expect(html).toContain('bg-warning/10');
    expect(html).not.toContain('Running, but nothing has happened');

    const active = render({
      ...titledRun,
      progress: progressOf({ last_observed_at: minutesAgo(9) }),
    });
    expect(active).toContain('active 9m ago');
    expect(active).not.toContain('bg-warning/10');
  });

  test('a run that has just started says so and keeps the strip as a placeholder', () => {
    const html = render(startingRun);

    expect(html).toContain('Starting…');
    expect(html).toContain('aria-label="No step has started"');
    expect(html).toContain('>starting<');
    expect(html).not.toContain('steps done');
  });

  test('shows none of the details', () => {
    const html = render(titledRun);
    for (const detail of [
      'Cancel',
      'Log',
      '← medium',
      'archon/task-42',
      'Reported cost',
      '/work/trees/task-42',
      'last message',
      'Reading the failing test.',
    ]) {
      expect(html).not.toContain(detail);
    }

    // Step durations would sit under the strip. Read only the strip: the card's run timer
    // is drawn from the real clock and can read any time, a step's duration included.
    const document = new Window().document;
    document.body.innerHTML = html;
    expect(document.body.querySelector('ol[aria-label$="steps done"]')?.textContent).toBe('');
  });

  test('a run whose list served no progress still names the nodes it reports active', () => {
    const html = render({ ...bareRun, activeNodes: ['parallel-a', 'parallel-b'] });

    expect(html).toContain('>parallel-a, parallel-b</b>');
    expect(html).not.toContain('steps done');
  });
});

describe('an expanded card', () => {
  test('names each step under the strip with its time and model, and quotes the last message', () => {
    const html = render(titledRun, true);

    expect(visible(html)).toContain('triage01:23sonnet ← medium');
    expect(visible(html)).toContain('implementopus ← large');
    expect(html).toContain('Then the parser.');
    expect(visible(html)).toContain('last message · implement · ');
  });

  test('lists the branch, model, cost and origin, the actions, and the internals', () => {
    const html = render(
      { ...titledRun, parentRunId: 'parent-run-id', adoptedFromRunId: 'earlier-run-id' },
      true
    );

    expect(html).toContain('archon/task-42');
    expect(html).toContain('claude/opus ← large · high effort');
    expect(html).toContain('Reported cost $1.50 (may be partial)');
    expect(html).toContain('Origin: CLI');
    expect(html).toContain('>Cancel<');
    expect(html).toContain('href="/console/r/0f3a9c1e-run"');
    expect(visible(html)).toContain('Run0f3a9c1e · archon-ship');
    expect(html).toContain('title="0f3a9c1e-run"');
    expect(visible(html)).toContain('Itemissue-42');
    expect(visible(html)).toContain('InputImplement the change');
    expect(visible(html)).toContain('Base branchdev');
    expect(html).toContain('/work/trees/task-42');
    expect(html).toContain('child of parentru');
    expect(html).toContain('continues earlierr');
  });

  test('a run on no item does not repeat its input as a fact', () => {
    expect(visible(render(noItemRun, true))).not.toContain('InputImplement the change');
  });

  test('a run with no branch of its own names the base it works from', () => {
    expect(render({ ...titledRun, progress: progressOf({ branch: null }) }, true)).toContain(
      'from dev'
    );
  });

  test('a shell command says why there is no message, and labels its steps as commands', () => {
    const html = render(commandRun, true);

    expect(html).toContain('No agent message yet: this run is in a shell command.');
    expect(visible(html)).toContain('build');
    expect(html.match(/>command</g)).toHaveLength(2);
    expect(html).not.toContain('last message');
  });

  test('a quiet run points to the log', () => {
    expect(visible(render(quietRun, true))).toContain(
      'Running, but nothing has happened for 13 minutes. Check the log.'
    );
  });

  test('a missing cost and a missing message render nothing in their place', () => {
    const html = render(unreportedRun, true);

    expect(html).not.toContain('title="Cost"');
    expect(html).not.toContain('last message');
    expect(html).not.toContain('No agent message');
    expect(html).not.toContain('message yet');
  });

  test('a run without progress shows no strip, message or activity, and keeps its actions', () => {
    const html = render({ ...titledRun, progress: null }, true);

    expect(html).not.toContain('steps done');
    expect(html).not.toContain('last message');
    expect(html).not.toContain('active ');
    expect(html).toContain('>Cancel<');
  });

  test('a paused card offers the log but no cancel', () => {
    const html = render({ ...titledRun, status: 'paused' }, true);

    expect(html).toContain('href="/console/r/0f3a9c1e-run"');
    expect(html).not.toContain('Cancel');
  });

  test('a run whose origin is not known shows no origin badge', () => {
    expect(render({ ...titledRun, origin: 'unknown' }, true)).not.toContain('Origin:');
  });
});

type Click = (event: { stopPropagation: () => void }) => void;

/** The click handler of the button labelled `label`, rendering function components on the way. */
function buttonClick(node: ReactNode, label: string): Click | undefined {
  let click: Click | undefined;
  Children.forEach(node, child => {
    if (!isValidElement<{ children?: ReactNode; onClick?: Click }>(child)) return;
    if (child.type === 'button' && child.props.children === label) click = child.props.onClick;
    else if (typeof child.type === 'function')
      click ??= buttonClick((child.type as (props: unknown) => ReactNode)(child.props), label);
    else click ??= buttonClick(child.props.children, label);
  });
  return click;
}

test("a card's Cancel asks first, and sends one cancel request only once confirmed", async () => {
  let click: Click | undefined;
  function Probe(): ReactElement {
    const card = ActiveRunCard({ run: titledRun, expanded: true });
    click = buttonClick(card, 'Cancel');
    return card;
  }
  renderToStaticMarkup(
    <MemoryRouter>
      <Probe />
    </MemoryRouter>
  );
  const original = { fetch: globalThis.fetch, confirm: globalThis.confirm };
  const requests: { path: string; method: string | undefined }[] = [];
  const questions: string[] = [];
  let answer = false;
  globalThis.confirm = (question?: string): boolean => {
    questions.push(question ?? '');
    return answer;
  };
  globalThis.fetch = Object.assign(
    async (input: RequestInfo | URL, init?: RequestInit) => {
      requests.push({
        path:
          typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url,
        method: init?.method,
      });
      return Response.json({ success: true });
    },
    { preconnect: original.fetch.preconnect }
  );
  const press = async (): Promise<void> => {
    click?.({ stopPropagation: () => undefined });
    await new Promise(resolve => setTimeout(resolve, 0));
  };
  try {
    expect(click).toBeDefined();
    await press();
    expect(questions).toHaveLength(1);
    expect(requests).toEqual([]);

    answer = true;
    await press();
    expect(questions).toHaveLength(2);
    expect(requests).toEqual([{ path: '/api/workflows/runs/0f3a9c1e-run/cancel', method: 'POST' }]);
  } finally {
    globalThis.fetch = original.fetch;
    globalThis.confirm = original.confirm;
  }
});

test('a paused run draws the step it waits at as waiting, with the time it has been there', () => {
  const html = render(
    {
      ...titledRun,
      status: 'paused',
      progress: progressOf({
        steps: [{ node_id: 'approve', state: 'running', started_at: minutesAgo(5) }],
      }),
    },
    true
  );

  expect(html).toContain('title="approve · waiting"');
  expect(html).toMatch(/approve<\/span><span[^>]*>05:0\d</);
  expect(visible(html)).toContain('Step 1 of 1 · approve');
  expect(html).not.toContain('last recorded');
});

test('a running card displays overdue tools without offering resume', () => {
  const html = render({
    ...bareRun,
    toolCallAttention: [
      {
        streamId: 's',
        nodeId: 'implement',
        provider: 'codex',
        toolCallId: 'call',
        name: 'bash',
        title: 'bun test [REDACTED]',
        startedAt: new Date(Date.now() - 1800000).toISOString(),
        lastProgressAt: new Date(Date.now() - 1800000).toISOString(),
        raisedAt: new Date().toISOString(),
        thresholdMs: 1800000,
      },
    ],
  });
  expect(html).toContain('Running · stalled');
  expect(html).toContain('bun test [REDACTED]');
  expect(html).toContain('no progress');
  expect(html).not.toContain('Resume');
  expect(html).not.toContain('stalled turns…');
});

test.each(['unreachable', 'unknown'] as const)(
  'a running card whose owner is %s keeps its status but stops looking live',
  observation => {
    const html = render({ ...titledRun, ownerObservation: observation });

    expect(html).toContain(
      observation === 'unreachable' ? 'Running · owner not answering' : 'Running · owner unknown'
    );
    expect(html).toContain('since launch');
    expect(visible(html)).toContain('last recorded Step 3 of 7');
    expect(html).not.toContain('animate-ping');
    expect(html).not.toContain('animate-pulse');
    expect(html).not.toContain('animate-step-stripe');
  }
);

test('a running card whose owner answers stays live, its running step moving', () => {
  const html = render({ ...titledRun, ownerObservation: 'reachable' });

  expect(html).toContain('animate-ping');
  expect(html).toContain('animate-step-stripe');
  expect(html).not.toContain('since launch');
});

/** The classes of the element that holds exactly `itemKey`; throws when no element does. */
function itemKeyClasses(run: Run, itemKey: string, expanded: boolean): string[] {
  const document = new Window().document;
  document.body.innerHTML = render(run, expanded);
  const element = [...document.body.querySelectorAll('span')].find(
    span => span.childElementCount === 0 && span.textContent === itemKey
  );
  if (element === undefined) throw new Error('card did not name the whole item key');
  return element.className.split(' ');
}

// An item key is the run's subject, and half of one identifies nothing: wherever a card
// shows the key, it shows all of it and wraps instead of truncating.
test.each(['running', 'paused'] as const)('a %s card names its whole item key', status => {
  const itemKey = `owner/${'r'.repeat(120)}#1`;
  for (const expanded of [false, true]) {
    expect(itemKeyClasses({ ...keyOnlyRun, status, itemKey }, itemKey, expanded)).not.toContain(
      'truncate'
    );
  }
  // A titled card leads with the title, and its details name the key.
  expect(itemKeyClasses({ ...titledRun, status, itemKey }, itemKey, true)).not.toContain(
    'truncate'
  );
});

/** The labels of the expanded card's internals rows, in order. */
function internalLabels(run: Run): string[] {
  const document = new Window().document;
  document.body.innerHTML = render(run, true);
  const internals = document.body.querySelector('[data-run-internals]');
  if (internals === null) throw new Error('expanded card rendered no internals');
  return [...internals.children].map(row => row.firstElementChild?.textContent ?? '');
}

test('an expanded card for a run on no item has no Item row', () => {
  expect(internalLabels(titledRun)).toContain('Item');
  expect(internalLabels(noItemRun)).not.toContain('Item');
});

test('a run no host continues reads as Needs you reads it, in a card and a row, with no resume time', () => {
  const run = toRun({
    id: 'given-up',
    workflow_name: 'review',
    codebase_id: null,
    status: 'paused',
    started_at: '2026-12-07T00:00:00.000Z',
    metadata: {
      wait: {
        owner: 'node',
        kind: 'time',
        nodeId: 'hold',
        waitingSince: '2026-12-07T00:00:00.000Z',
        resumeAt: '2026-12-07T01:00:00.000Z',
        pauseId: 'p1',
      },
    },
  });
  const stuck: StuckRun = {
    runId: 'given-up',
    workflow: 'review',
    projectId: null,
    projectName: null,
    itemKey: null,
    label: 'Cannot continue',
    reason: 'The worktree it runs in was removed, so no host resumes it.',
    command: null,
    resumable: false,
  };
  const before = render(run);
  expect(before).toContain('Waiting until scheduled time');
  set(K.railAttention, { runs: [], stuck: [stuck], entries: [], asks: [], degraded: [] });
  try {
    for (const html of [
      render(run),
      renderToStaticMarkup(
        <MemoryRouter>
          <ActiveRunRows runs={[run]} showProject={false} selectedRunId={null} expanded={false} />
        </MemoryRouter>
      ),
    ]) {
      expect(visible(html)).toContain('Cannot continue');
      expect(html).toContain('no host resumes it');
      expect(html).toContain('Abandon');
      expect(html).not.toContain('Waiting until scheduled time');
      expect(html).not.toContain('resume</');
      expect(html).not.toContain('>Resume<');
    }
  } finally {
    invalidate(K.railAttention);
  }
});

test.each([
  ['Resume', ResumeButton],
  ['Abandon', AbandonButton],
] as const)('%s on a card acts without the click opening the run', (_, Button) => {
  let acted = 0;
  let stopped = 0;
  const button = Button({ busy: null, onClick: () => (acted += 1) }) as ReactElement<{
    onClick: (event: { stopPropagation: () => void }) => void;
  }>;
  button.props.onClick({ stopPropagation: () => (stopped += 1) });
  expect([acted, stopped]).toEqual([1, 1]);
});
