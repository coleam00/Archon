import { describe, expect, test } from 'bun:test';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router';
import type { Run } from '../primitives/run';
import { ActiveRunRows } from './ActiveRunRows';
import { activeRuns, progressOf, running, visible } from './run-views.test-fixtures';

const {
  attentionRun,
  commandRun,
  keyOnlyRun,
  noItemRun,
  parallelRun,
  quietRun,
  startingRun,
  pausedRun,
  titledRun,
  unreportedRun,
} = activeRuns();

function render(runs: Run[], expanded = false): string {
  return renderToStaticMarkup(
    <MemoryRouter>
      <ActiveRunRows
        runs={runs}
        showProject={false}
        selectedRunId={null}
        expanded={expanded}
        keep={() => undefined}
      />
    </MemoryRouter>
  );
}

describe('a compact row', () => {
  test('sits under one header naming every column', () => {
    const html = render([titledRun, keyOnlyRun]);

    expect(visible(html)).toMatch(/^ItemWorkflowProgressModelRunningActivity/);
    expect(html.match(/data-run-id=/g)).toHaveLength(2);
    expect(html).not.toContain('<article');
  });

  test('shows a titled item, its workflow, position, model, time and activity', () => {
    const html = render([titledRun]);

    expect(html).toMatch(/<span class="[^"]*text-text-tertiary[^"]*">#42<\/span> Fix the parser/);
    expect(html).toContain('>archon-ship<');
    expect(visible(html)).toContain('3/7implement');
    expect(html).toContain('aria-label="2 of 7 steps done"');
    expect(html).toContain('title="claude/opus ← large · high effort">opus<');
    expect(html).toContain('active 4m ago');
    expect(html).not.toContain('Steps');
  });

  test('a long title truncates and carries the whole title as its tooltip', () => {
    const title = `#42 ${'A very long item title '.repeat(8).trim()}`;
    const html = render([{ ...titledRun, itemTitle: title }]);

    expect(html).toMatch(new RegExp(`class="[^"]*truncate[^"]*" title="${title}"`));
  });

  test('shows a key-only item in mono, an item-less run its input, and a run with neither nothing', () => {
    expect(render([keyOnlyRun])).toMatch(
      /<span class="[^"]*font-mono[^"]*" title="issue-42">issue-42</
    );
    expect(render([noItemRun])).toContain('title="Implement the change"');
    expect(render([{ ...noItemRun, userMessage: '' }])).toContain('<span class="min-w-0"></span>');
  });

  test('parallel steps on two models count the steps and name both models', () => {
    const html = render([parallelRun]);

    expect(visible(html)).toContain('3×code, tests, docs');
    expect(visible(html)).toContain('opus + sonnet');

    const three = render([
      {
        ...parallelRun,
        progress: progressOf({
          steps: [
            running('a', 'claude', 'opus'),
            running('b', 'codex', 'gpt-5.5'),
            running('c', 'claude', 'sonnet'),
          ],
        }),
      },
    ]);
    expect(visible(three)).toContain('opus + gpt-5.5 +1');
  });

  test('a running shell command names no model and says it is running a command', () => {
    const html = render([commandRun]);

    expect(html).toContain('>shell command<');
    expect(html).toContain('running a command');
  });

  test('a quiet row is tinted amber and says for how long', () => {
    const html = render([quietRun]);

    expect(html).toContain('bg-warning/10');
    expect(html.match(/quiet 13m/g)?.length).toBeGreaterThan(0);
    expect(render([titledRun])).not.toContain('bg-warning/10');
  });

  test('a run that has just started says so and draws a placeholder strip', () => {
    const html = render([startingRun]);

    expect(html).toContain('starting…');
    expect(html).toContain('aria-label="No step has started"');
    expect(html).toContain('>starting<');
  });

  test("a paused run's wait opens under its row without the details", () => {
    const html = render([attentionRun]);

    expect(html).toContain('Rotate the key');
    expect(html).toContain('Abandon');
    expect(html).toContain('Waiting for action');
  });
});

describe('an expanded row', () => {
  test('opens its steps, last message and run facts with the actions', () => {
    const html = render([titledRun], true);

    expect(visible(html)).toContain('Steps');
    expect(visible(html)).toContain('triagesonnet ← medium01:23');
    expect(visible(html)).toContain('implementopus ← large');
    expect(visible(html)).toContain('Last message');
    expect(html).toContain('Then the parser.');
    expect(visible(html)).toContain('implement · ');
    expect(visible(html)).toContain('Brancharchon/task-42');
    expect(render([pausedRun], true)).toContain('Reported cost $1.50 (may be partial)');
    expect(html).toContain('Origin: CLI');
    expect(visible(html)).toContain('Run0f3a9c1e');
    expect(visible(html)).toContain('InputImplement the change');
    expect(html).toContain('>Cancel<');
    expect(html).toContain('href="/console/r/0f3a9c1e-run"');
  });

  test('a shell command says why there is no message, and labels its steps as commands', () => {
    const html = render([commandRun], true);

    expect(html).toContain('No agent message yet: this run is in a shell command.');
    expect(html.match(/>command</g)).toHaveLength(2);
  });

  test('a quiet run points to the log', () => {
    expect(visible(render([quietRun], true))).toContain(
      'Running, but nothing has happened for 13 minutes. Check the log.'
    );
  });

  test('a missing cost and a missing message render nothing in their place', () => {
    const html = render([unreportedRun], true);

    expect(html).not.toMatch(/<dt[^>]*>Cost<\/dt>/);
    expect(html).not.toContain('Last message');
    expect(html).not.toContain('No agent message');
  });

  test('a run that has just started lists no steps', () => {
    const html = render([startingRun], true);

    expect(visible(html)).not.toContain('Steps');
    expect(visible(html)).toContain('Run0f3a9c1e');
  });
});
