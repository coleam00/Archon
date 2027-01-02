import { expect, test } from 'bun:test';
import { Window } from 'happy-dom';
import { renderToStaticMarkup } from 'react-dom/server';
import { costReport, detailFixture, withTokens } from '../primitives/run.test-fixtures';
import { toDetailRun } from '../primitives/run';
import { RunFinishedLine } from './RunLifecycle';

test('a completed execution with a failed authored outcome shows its explanation', () => {
  const html = renderToStaticMarkup(<RunFinishedLine run={toDetailRun(detailFixture.run)} />);
  expect(html).toContain('Completed');
  expect(html).toContain('Outcome: failed');
  expect(html).toContain('An open PR already implements this fix.');
});

test('the finished line shows the tokens of a run whose cost was not reported', () => {
  const usage = withTokens(
    costReport(null, 'unknown', [{ path: 'plan', reason: 'unsupported' }]),
    { input: 1_200_000, output: 30_000 },
    'complete'
  );
  const html = renderToStaticMarkup(
    <RunFinishedLine run={toDetailRun({ ...detailFixture.run, usage })} />
  );
  expect(html).toContain('1.2M in / 30K out');
});

test('a run that failed at launch shows the reason; a failed node leaves it to the node row', () => {
  const failed = (first_failed_node: string | null) =>
    toDetailRun({
      ...detailFixture.run,
      status: 'failed',
      outcome: null,
      completed_outcome: null,
      displayed_outcome: null,
      terminal_record: {
        ...detailFixture.run.terminal_record!,
        status: 'failed',
        error: 'Cannot determine git remote',
        first_failed_node,
      },
    });
  const atLaunch = renderToStaticMarkup(<RunFinishedLine run={failed(null)} />);
  expect(atLaunch).toContain('>Failed<');
  expect(atLaunch).toContain('Why it failed');
  expect(atLaunch).toContain('Cannot determine git remote');
  expect(renderToStaticMarkup(<RunFinishedLine run={failed('boom')} />)).not.toContain(
    'Cannot determine git remote'
  );
});

test('a failed run shows what is beside it in the words the server sends', () => {
  const run = toDetailRun({
    ...detailFixture.run,
    status: 'failed',
    stop_facts_lines: ['caused by run-1', '  branch: (empty)'],
  });
  const html = renderToStaticMarkup(<RunFinishedLine run={run} />);
  for (const line of run.stopFactsLines ?? []) expect(html).toContain(line);
  expect(run.stopFactsLines).toHaveLength(2);
});

test('a run an operator cancelled says Cancelled', () => {
  const run = toDetailRun({
    ...detailFixture.run,
    status: 'cancelled',
    outcome: null,
    completed_outcome: null,
    displayed_outcome: null,
    terminal_record: null,
  });
  expect(renderToStaticMarkup(<RunFinishedLine run={run} />)).toContain('>Cancelled<');
});

test('a run ended by its own cancel node says so and shows its whole reason, not as a failure', () => {
  const run = toDetailRun({
    ...detailFixture.run,
    status: 'cancelled',
    outcome: null,
    completed_outcome: null,
    displayed_outcome: null,
    terminal_record: null,
    metadata: {
      cancelled_by_node: { node_id: 'stop', reason: 'nothing to ship\nthe plan is empty' },
    },
  });
  const document = new Window().document;
  document.body.innerHTML = renderToStaticMarkup(<RunFinishedLine run={run} />);
  const text = document.body.textContent;
  expect(text).toContain('Ended by the workflow');
  expect(text).not.toContain('Cancelled');
  expect(text).toContain('Why it ended');
  expect(text).toContain("At node 'stop': nothing to ship\nthe plan is empty");
  expect(document.body.querySelector('[role="alert"]')).toBeNull();
  expect(document.body.querySelector('[role="status"]')?.textContent).toContain("At node 'stop'");
});
