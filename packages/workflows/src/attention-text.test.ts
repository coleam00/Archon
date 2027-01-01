import { describe, expect, test } from 'bun:test';
import type { AttentionQueueItem } from './attention-queue-item';
import {
  attentionItemWithoutRunLines,
  refusedStartLines,
  runAttentionLines,
  runStopRecordLines,
  stopCause,
  refusalReasonText,
} from './attention-text';
import { attentionQueueItemSchema, limitFields } from './attention-queue-item';
import { CLI_WORKFLOW_SURFACE } from './deps';
import type { RestartFrom } from './schemas/restart-from';
import type { RunAttentionInput } from './schemas/run-attention';

const CHAT = {};
const ID = 'run-1';

const operatorPause = { requested: { by: null, via: 'cli', at: '2026-12-01T10:00:00.000Z' } };

/** A run paused at a usage-limit wait on node `build`. */
const limitedRun: RunAttentionInput = {
  id: ID,
  status: 'paused',
  metadata: {
    wait: {
      owner: 'node',
      nodeId: 'build',
      kind: 'quota',
      pauseId: 'pause-1',
      waitingSince: '2026-12-01T10:00:00.000Z',
      resumeAt: '2026-12-01T11:00:00.000Z',
    },
  },
};

describe('runAttentionLines', () => {
  test('a stall lists each call and the CLI-only next steps on every surface', () => {
    const run: RunAttentionInput = {
      id: ID,
      status: 'running',
      metadata: {
        tool_call_attention: [
          {
            streamId: 's1',
            nodeId: 'build',
            provider: 'claude',
            toolCallId: 't1',
            name: 'Bash',
            title: 'bun test',
            startedAt: '2026-12-01T10:00:00.000Z',
            lastProgressAt: '2026-12-01T10:00:00.000Z',
            raisedAt: '2026-12-01T10:05:00.000Z',
            thresholdMs: 60_000,
          },
        ],
      },
    };
    const chat = runAttentionLines(CHAT, run);
    expect(chat[0]).toBe('Tool calls need attention; work remains running.');
    expect(chat[1]).toMatch(/^build · claude · Bash: bun test \(running \d+s; no progress \d+s\)$/);
    expect(chat.slice(2)).toEqual([
      'Inspect: `archon workflow logs run-1`',
      "End the run's stalled turns, which discards their unfinished work: archon workflow end-turn --run run-1; or keep waiting: the run is still running",
    ]);
    expect(runAttentionLines(CLI_WORKFLOW_SURFACE, run).slice(2)).toEqual(chat.slice(2));
  });

  test('an operator-paused run asks only for a resume; a gate beside it is history', () => {
    const run: RunAttentionInput = {
      id: ID,
      status: 'paused',
      metadata: {
        pause_cause: 'operator',
        operator_pause: { ...operatorPause, pausedAt: '2026-12-01T10:01:00.000Z' },
        approval: { nodeId: 'review', message: 'Ship it?' },
      },
    };
    expect(runAttentionLines(CHAT, run)).toEqual([
      'Paused by an operator (cli) at 2026-12-01T10:01:00.000Z',
      'Resume: `archon workflow resume --run run-1`',
    ]);
  });

  test('a requested pause on a running run says when it takes effect', () => {
    const run: RunAttentionInput = {
      id: ID,
      status: 'running',
      metadata: { operator_pause: operatorPause },
    };
    expect(runAttentionLines(CHAT, run)).toEqual([
      'Pause requested by an operator (cli) at 2026-12-01T10:00:00.000Z; takes effect when the running nodes, loop rounds and list items finish',
    ]);
  });

  test('a usage-limit wait says when it retries, and how to retry sooner or stop', () => {
    const run = limitedRun;
    expect(runAttentionLines(CHAT, run)).toEqual([
      "Waiting out a provider usage or rate limit at 'build'; tries again by itself at 2026-12-01T11:00:00.000Z",
      'Retry sooner: `archon workflow resume --run run-1`',
      'Stop it: `archon workflow abandon --run run-1`',
    ]);
    // A failure that recorded a provider but no credential names the provider and offers no
    // switch: a switch releases nothing it cannot name.
    expect(runAttentionLines(CHAT, run, { provider: 'claude' })).toEqual([
      "Waiting out the claude usage or rate limit at 'build'; tries again by itself at 2026-12-01T11:00:00.000Z",
      'Retry sooner: `archon workflow resume --run run-1`',
      'Stop it: `archon workflow abandon --run run-1`',
    ]);
  });

  test('a usage-limit wait whose failure recorded a stored credential names it and the switch', () => {
    const lines = runAttentionLines(CHAT, limitedRun, {
      provider: 'claude',
      credential: { vendor: 'anthropic', source: 'archon', name: 'work' },
    });
    expect(lines).toEqual([
      "Waiting out the claude usage or rate limit on anthropic credential 'work' at 'build'; tries again by itself at 2026-12-01T11:00:00.000Z",
      "credentialUse (on the CLI: `archon credential use --vendor anthropic --name <name>`, or `archon credential use --vendor anthropic --name <name> --project <id|name|key>` for a project's default) sets another anthropic default; it goes again on the next wake pass",
      'Retry sooner: `archon workflow resume --run run-1`',
      'Stop it: `archon workflow abandon --run run-1`',
    ]);
  });

  test("a usage-limit wait on the provider's own login says to store a credential before the switch", () => {
    const lines = runAttentionLines(CHAT, limitedRun, {
      provider: 'claude',
      credential: { vendor: 'anthropic', source: 'native' },
    });
    expect(lines[0]).toContain("on the provider's own anthropic login at 'build'");
    expect(lines[1]).toContain('archon ai key set anthropic --name <name>');
    expect(lines[2]).toStartWith(
      'credentialUse (on the CLI: `archon credential use --vendor anthropic'
    );
    expect(lines.slice(3)).toEqual([
      'Retry sooner: `archon workflow resume --run run-1`',
      'Stop it: `archon workflow abandon --run run-1`',
    ]);
  });

  test("a run waiting on its sub-run sends the operator to the sub-run's attention read", () => {
    const blocked: RunAttentionInput = {
      id: ID,
      status: 'paused',
      metadata: {
        wait: {
          owner: 'node',
          nodeId: 'review',
          kind: 'children',
          pauseId: 'p1',
          waitingSince: '2026-08-28T10:00:00.000Z',
          childRunIds: ['child-1'],
        },
      },
    };
    expect(runAttentionLines(CHAT, blocked)).toEqual([
      "Waiting on sub-run child-1 at 'review'; this run continues by itself when it finishes.",
      'What it needs, and how to answer it: `archon workflow attention child-1`',
    ]);
  });

  test('a run blocked on many sub-runs stays one size and points at the attention list', () => {
    const childRunIds = Array.from({ length: 500 }, (_, index) => `child-${String(index)}`);
    const lines = runAttentionLines(CHAT, {
      id: ID,
      status: 'paused',
      metadata: {
        wait: {
          owner: 'node',
          nodeId: 'review',
          kind: 'children',
          pauseId: 'p1',
          waitingSince: '2026-12-01T10:00:00.000Z',
          childRunIds,
        },
      },
    });
    // Two lines however wide: the count, then the attention list, from its project or anywhere.
    expect(lines).toHaveLength(2);
    expect(lines[0]).toContain('500 sub-runs');
    expect(lines[1]).toContain('`archon workflow attention --project <project>`');
    expect(lines.join('\n')).not.toMatch(/approve|reject|respond|run id/);
    // It names no stored field.
    expect(lines.join('\n')).not.toContain('metadata');
  });

  test('a terminal run needs nothing', () => {
    expect(runAttentionLines(CHAT, { id: ID, status: 'completed', metadata: {} })).toEqual([]);
  });
});

describe('stopCause', () => {
  const refusal = {
    receiptId: 'r-1',
    bindingId: 'b-1',
    workflow: 'review',
    refusedAt: '2026-12-01T10:00:00.000Z',
  };

  test('says each cause in words, joined, without naming the run', () => {
    expect(
      stopCause({
        limit: {
          name: 'fix-loop',
          starts: 2,
          granted: 1,
          used: 3,
          bindingId: 'b-0',
          workflow: 'fix',
        },
        refused: [
          { ...refusal, reason: 'no_default_provider' },
          {
            ...refusal,
            workflow: 'ship',
            reason: 'launch_preparation_failed',
            binding: {
              file: 'triggers/ship.yaml',
              reason: 'it names no stage ship',
              fix: 'edit it',
            },
          },
        ],
        handOffIncomplete: [{ file: 'triggers/a.yaml', reason: 'bad yaml', fix: 'edit it' }],
      })
    ).toBe(
      "its start of fix was refused at start limit 'fix-loop': 3 of 3 starts used" +
        ' and the start of review was refused: no default AI provider is set' +
        ' and the start of ship was refused: it names no stage ship' +
        ' and its hand-off may be incomplete: a trigger file that may bind its end does not read'
    );
  });

  test('is undefined for a stop that records no cause', () => {
    expect(stopCause({})).toBeUndefined();
  });
});

describe('a stopped refusal with a reason a newer binary wrote', () => {
  const refused = {
    receiptId: 'r-1',
    bindingId: 'b-1',
    workflow: 'review',
    reason: 'reason_from_a_newer_archon',
    refusedAt: '2026-12-01T10:00:00.000Z',
  };

  test('says the start was refused for an unknown reason, quoting the code, with its commands', () => {
    const lines = refusedStartLines([refused]);
    expect(lines[0]).toBe(
      "the start of review (binding b-1) was refused before launch at 2026-12-01T10:00:00.000Z: a reason this version of Archon does not know ('reason_from_a_newer_archon')"
    );
    expect(lines.some(line => line.includes('archon start retry'))).toBe(true);
    expect(lines.at(-1)).toBe('see the refusal: archon start inspect r-1');
  });

  test('reads as a stopped attention item, as the attention feed parses it', () => {
    const item = {
      kind: 'stopped',
      project: null,
      priority: false,
      revision: 1,
      labels: {},
      pausedAt: '2026-12-01T10:00:00.000Z',
      ref: 'stopped:run-9',
      item: { id: 'i-1', projectKey: 'acme/web', key: 'pr-7' },
      stoppedIn: { runId: 'run-9', workflow: 'build', outcome: null },
      summary: null,
      checkout: null,
      refused: [refused],
      restart: 'record',
    };
    expect(attentionQueueItemSchema.parse(item)).toMatchObject({ refused: [refused] });
  });
});

describe('a stopped refusal whose inputs were refused while mapped', () => {
  test('names the binding fix and the route that works, never a retry it cannot accept', () => {
    const lines = refusedStartLines([
      {
        receiptId: 'r-1',
        bindingId: 'b-1',
        workflow: 'review',
        reason: 'inputs_unmapped',
        refusedAt: '2026-12-01T10:00:00.000Z',
        binding: {
          file: '.archon/triggers/review.yaml',
          reason: 'it maps input pr from a field the event lacks',
          fix: 'archon trigger remove b-1',
        },
      },
    ]);
    expect(lines.slice(1)).toEqual([
      'its binding is .archon/triggers/review.yaml',
      'fix: archon trigger remove b-1',
      'archon start retry does not apply: it was refused while its inputs were mapped, so no start was recorded; fix what the refusal names, then start the stage by hand or let its cause happen again (a source delivering the event, a fire, or the run ending again)',
      'see the refusal: archon start inspect r-1',
    ]);
  });
});

describe('a stopped refusal made after its start was recorded, with no start kept', () => {
  test('says its start was recorded and is not kept, never that its inputs were mapped', () => {
    const lines = refusedStartLines([
      {
        receiptId: 'r-1',
        bindingId: 'b-1',
        workflow: 'review',
        reason: 'launch_preparation_failed',
        refusedAt: '2026-12-01T10:00:00.000Z',
        retryable: false,
      },
    ]);
    expect(lines).toContain(
      'archon start retry does not apply: it was refused after its start was recorded, but that start is not kept, so there is nothing to retry; fix what the refusal names, then start the stage by hand or let its cause happen again (a source delivering the event, a fire, or the run ending again)'
    );
  });
});

describe('a stopped wake refused while it mapped', () => {
  test('names a start by hand, never a retry, a redelivery or a fire', () => {
    const lines = refusedStartLines([
      {
        receiptId: 'r-1',
        bindingId: 'b-1',
        workflow: 'review',
        reason: 'checkout_refused',
        refusedAt: '2026-12-01T10:00:00.000Z',
        route: { kind: 'wake' },
        retryable: false,
      },
    ]);
    expect(lines.slice(1, -1)).toEqual([
      "archon start retry does not apply: it was refused while its wake carried the waiting run's inputs or checkout, so no start was recorded, and once its wait has closed no event meets it; start the stage by hand: `archon workflow run` on its item, with the inputs it requires",
    ]);
  });
});

describe('how a failed run goes on', () => {
  const base = { project: null, priority: false, revision: 1, labels: {}, pausedAt: null };
  const item = { id: 'i-1', projectKey: 'acme/web', key: 'pr-7' };
  const stopped = (
    failed: NonNullable<Extract<AttentionQueueItem, { kind: 'stopped' }>['failed']>,
    restart: RestartFrom = 'record'
  ): Extract<AttentionQueueItem, { kind: 'stopped' }> => ({
    ...base,
    kind: 'stopped',
    ref: 'stopped:run-9',
    item,
    stoppedIn: { runId: 'run-9', workflow: 'build', outcome: null },
    summary: null,
    failed,
    ...(restart === 'record' ? { restartable: true as const } : {}),
    restart,
  });
  const runFailed = (
    failed: Extract<AttentionQueueItem, { kind: 'run_failed' }>['failed'],
    restart: RestartFrom
  ): Extract<AttentionQueueItem, { kind: 'run_failed' }> => ({
    ...base,
    kind: 'run_failed',
    ref: 'run-failed:run-9',
    item,
    failedIn: { runId: 'run-9', workflow: 'build' },
    failed,
    restart,
  });
  const resume =
    'to clear this, fix what its error names, then resume it; a resume keeps its own workflow files and any installed pack as they were at its start, so a fix in those needs a new start; its completed steps are kept and not repeated, except an always_run step, one whose input changed, or the steps of a loop_group round that did not finish: archon workflow resume --run run-9';
  const fromRecord =
    'start it again from its record, which runs every step again, the completed ones too, and closes this once it completes: archon workflow restart --run run-9';
  const fromBinding =
    "start it again with a new event its binding matches, which runs every step again, the completed ones too: it ran on a pull request's head, which a restart from its record cannot read";
  const byOperator =
    "start it again with a new request on that pull request, made as the first one was (a comment there, or runStart with pullRequest), which runs every step again, the completed ones too: it ran on a pull request's head, which a restart from its record cannot read";
  const otherInputs =
    'or start over with other inputs, which runs every step again, the completed ones too: archon workflow run --workflow build --project <project> --supersedes run-9 --input <name>=<value>';
  const abandonIt = 'or abandon it: archon workflow abandon --run run-9';

  test('one that can be resumed leads with the resume, and its restart says it repeats steps', () => {
    const failed = { error: 'boom', resumeRefusal: null };
    expect(attentionItemWithoutRunLines(stopped(failed))).toEqual([
      'build failed: boom',
      resume,
      `or ${fromRecord}`,
      otherInputs,
      'or end the item, which closes this: archon item end --project acme/web --item pr-7 --reason <why> --as <name>',
      'or abandon the run, which closes this and removes its worktree: archon workflow abandon --run run-9',
      'show the run: archon workflow get run-9',
      'read the item: archon workflow runs --item-of run-9',
    ]);
    for (const [restart, again] of [
      ['record', fromRecord],
      ['binding', fromBinding],
      ['operator', byOperator],
    ] as const)
      expect(attentionItemWithoutRunLines(runFailed(failed, restart))).toEqual([
        'build failed: boom',
        'no stop on the item shows this failure; a later step on it that completes clears it',
        resume,
        `or ${again}`,
        abandonIt,
        'show the run: archon workflow get run-9',
        'read the item: archon workflow runs --item-of run-9',
      ]);
    for (const [restart, again] of [
      ['binding', fromBinding],
      ['operator', byOperator],
    ] as const) {
      const lines = attentionItemWithoutRunLines(stopped(failed, restart));
      expect(lines.slice(1, 3)).toEqual([resume, `or ${again}`]);
      expect(lines.join('\n')).not.toContain('--supersedes');
    }
  });

  test.each([
    ['files_retired', 'run-file retention removed its files', ''],
    ['source_unavailable', 'its workflow source is gone or could not be used', ''],
    ['no_checkout', 'it failed before its checkout was prepared', ''],
    ['checkout_released', 'its worktree was removed or is being removed', ''],
    [
      'checkout_missing',
      'its working directory does not exist on this host; if another host has it, resume it there',
      '',
    ],
    [
      'budget_refused',
      'its run budget refuses more work, and a resume keeps that budget and what the run used',
      'raise or change the budget in the workflow, then ',
    ],
    [
      'max_iterations',
      'a loop_group in it used all its max_iterations, and a resume starts no other round',
      'raise max_iterations in the workflow, then ',
    ],
    [
      'child_limit',
      'that workflow is in an installed pack, and a resume keeps the pack as it was when the run started',
      '',
    ],
    [
      'child_cancelled',
      'a sub-run was cancelled, and a resume takes it as it ended and fails again',
      '',
    ],
  ] as const)('one refused as %s says why in place of the resume', (resumeRefusal, why, first) => {
    const failed = { error: 'boom', resumeRefusal };
    for (const [lines, others] of [
      [attentionItemWithoutRunLines(stopped(failed)), otherInputs],
      [attentionItemWithoutRunLines(runFailed(failed, 'record')), abandonIt],
    ] as const) {
      const refused = lines.indexOf(`it cannot be resumed: ${why}`);
      expect(refused).toBeGreaterThan(0);
      expect(lines.slice(refused + 1, refused + 3)).toEqual([
        `to clear this, ${first}${fromRecord}`,
        others,
      ]);
      expect(lines.join('\n')).not.toContain('workflow resume');
    }
  });

  test('limits its children used up are raised first, whichever command follows', () => {
    const childLimits = [
      { workflow: 'review', limit: 'max_iterations', checkout: '/work/run-9' },
      { workflow: 'deploy', limit: 'budget_refused' },
    ] as const;
    const lines = (resumeRefusal: 'checkout_released' | null) =>
      attentionItemWithoutRunLines(
        runFailed({ error: 'boom', resumeRefusal, childLimits: [...childLimits] }, 'record')
      );
    const limits = [
      'the limit is in review, which it started: a loop_group in it used all its max_iterations',
      'the limit is in deploy, which it started: its run budget refuses more work',
    ];
    const restart = `raise max_iterations in review in the project and raise or change the budget in deploy, then ${fromRecord}`;
    const open = lines(null);
    const at = open.indexOf(limits[0]);
    expect(open.slice(at, at + 2)).toEqual(limits);
    expect(open[at + 2]).toStartWith(
      "to clear this, raise max_iterations in review in this run's checkout (/work/run-9) and raise or change the budget in deploy, then resume it;"
    );
    expect(open[at + 3]).toBe(`or ${restart}`);
    const refused = lines('checkout_released');
    expect(refused.slice(at, at + 4)).toEqual([
      ...limits,
      'it cannot be resumed: its worktree was removed or is being removed',
      `to clear this, ${restart}`,
    ]);
  });

  test("a timer's entry says how often it failed and since when, advises on its newest run, and one abandon closes all", () => {
    const { item: _item, ...entry } = runFailed({ error: 'boom', resumeRefusal: null }, 'record');
    const timer = {
      sourceInstanceId: 'reports',
      bindingId: 'nightly',
      firstFailedAt: '2026-12-01T10:00:00.000Z',
      lastFailedAt: '2026-12-03T10:00:00.000Z',
    };
    expect(attentionItemWithoutRunLines({ ...entry, timer: { ...timer, count: 3 } })).toEqual([
      'build failed 3 times since 2026-12-01T10:00:00.000Z, last: boom',
      "timer nightly started it on no item, so nothing else shows this failure; the timer's next run that completes clears it",
      resume.replace('resume it;', 'resume the newest run;'),
      `or ${fromRecord.replace('start it', 'start the newest run')}`,
      'or abandon the newest run, which closes all 3 failures: archon workflow abandon --run run-9',
      'show the run: archon workflow get run-9',
    ]);
    const once = attentionItemWithoutRunLines({ ...entry, timer: { ...timer, count: 1 } });
    expect(once[0]).toBe('build failed: boom');
    expect(once.slice(2, 5)).toEqual([resume, `or ${fromRecord}`, abandonIt]);
  });

  test('a run on no item says no other run clears it, and offers no new event as a way to', () => {
    const lines = (resumeRefusal: 'checkout_released' | null, restart: RestartFrom = 'binding') => {
      const { item: _item, ...entry } = runFailed({ error: 'boom', resumeRefusal }, restart);
      return attentionItemWithoutRunLines(entry);
    };
    const [separate, show] = [
      "it ran on a pull request's head, which a restart from its record cannot read; a new event its binding matches does its work again and leaves this listed",
      'show the run: archon workflow get run-9',
    ];
    expect(lines(null)).toEqual([
      'build failed: boom',
      'it ran on no item, so nothing else shows this failure and no other run of its workflow clears it',
      resume,
      abandonIt,
      separate,
      show,
    ]);
    // With no way to go on, the abandon is what clears it.
    expect(lines('checkout_released').slice(2)).toEqual([
      'it cannot be resumed: its worktree was removed or is being removed',
      abandonIt.replace('or ', 'to clear this, '),
      separate,
      show,
    ]);
    expect(lines(null, 'operator').slice(-2)).toEqual([
      "it ran on a pull request's head, which a restart from its record cannot read; a new request on that pull request, made as the first one was (a comment there, or runStart with pullRequest) does its work again and leaves this listed",
      show,
    ]);
  });
});

test('a drain failed only on a damaged receipt document names the document and the drain', () => {
  const document = 'resource/receipts/abc.json';
  expect(
    attentionItemWithoutRunLines({
      project: null,
      priority: false,
      revision: 1,
      labels: {},
      pausedAt: '2026-12-16T18:00:00.000Z',
      kind: 'drain_failed',
      ref: 'drain-failed:h1',
      host: { hostId: 'h1', cause: 'boom', failedAt: '2026-12-16T18:00:00.000Z' },
      starts: [{ kind: 'damaged_receipt', document }],
      drainWith: 'archon trigger drain --host h1',
    })
  ).toEqual([
    'the drain of host h1 has failed since 2026-12-16T18:00:00.000Z: boom',
    `receipt document ${document} does not read; repair or remove it`,
    'once what the cause names is fixed, drain it again: archon trigger drain --host h1',
  ]);
});

test('a start a usage limit holds names the credential and the command that switches it', () => {
  const lines = attentionItemWithoutRunLines({
    project: null,
    priority: false,
    revision: 1,
    labels: {},
    pausedAt: null,
    kind: 'usage_limited_start',
    ref: 'usage-limited:req-1',
    start: { requestId: 'req-1', resource: 'repo', hostId: 'h1', workflow: 'deliver' },
    ...limitFields({
      provider: 'claude',
      credential: { vendor: 'anthropic', source: 'archon', name: 'work' },
    }),
    resetAt: '2026-12-16T18:00:00.000Z',
    heldBy: 'run-1',
  });
  expect(lines[0]).toContain("the claude usage or rate limit on anthropic credential 'work'");
  // The holding run can be in another project: the line itself gives the command to type.
  expect(lines[1]).toBe(
    "credentialUse (on the CLI: `archon credential use --vendor anthropic --name <name>`, or `archon credential use --vendor anthropic --name <name> --project <id|name|key>` for a project's default) sets another anthropic default; the next drain retries it"
  );
});

test("a start held by a limit on the provider's own login says to store a credential first", () => {
  const lines = attentionItemWithoutRunLines({
    project: null,
    priority: false,
    revision: 1,
    labels: {},
    pausedAt: null,
    kind: 'usage_limited_start',
    ref: 'usage-limited:req-1',
    start: { requestId: 'req-1', resource: 'repo', hostId: 'h1', workflow: 'deliver' },
    ...limitFields({ provider: 'claude', credential: { vendor: 'anthropic', source: 'native' } }),
    resetAt: '2026-12-16T18:00:00.000Z',
    heldBy: 'run-1',
  });
  expect(lines[0]).toContain("on the provider's own anthropic login");
  // credentialUse only names a stored credential, so the store step comes before the switch.
  expect(lines[1]).toContain('archon ai key set anthropic --name <name>');
  expect(lines[1]).toContain('archon ai login anthropic --name <name>');
  expect(lines[2]).toContain('archon credential use --vendor anthropic --name <name>');
});

describe('a start refused at its used limit', () => {
  const base = { project: null, priority: false, revision: 1, labels: {}, pausedAt: null };
  const item = { id: 'i-1', projectKey: 'acme/web', key: 'pr-7' };
  const limit = {
    name: 'rounds',
    starts: 2,
    granted: 0,
    used: 2,
    bindingId: 'b-1',
    workflow: 'build',
  };
  const granted =
    "one more start: an answer to an asks-settled binding that grants 'rounds', or an admin's archon start retry --start r-1 --binding b-1 --grant";
  const plainRetry = (lines: string[]) =>
    lines.filter(line => line.includes('archon start retry') && !line.includes('--grant'));

  test('on its causing run, offers an answer or a granted retry, and no plain retry', () => {
    const lines = attentionItemWithoutRunLines({
      ...base,
      kind: 'stopped',
      ref: 'stopped:run-9',
      item,
      stoppedIn: { runId: 'run-9', workflow: 'plan', outcome: null },
      summary: null,
      limit: { ...limit, receiptId: 'r-1' },
      restart: 'record',
    });
    expect(lines).toContain(granted);
    expect(plainRetry(lines)).toEqual([]);
  });

  test('on its own item, offers the same', () => {
    const lines = attentionItemWithoutRunLines({
      ...base,
      kind: 'refused_start',
      ref: 'refused:r-1:b-1',
      item,
      start: {
        startId: null,
        receiptId: 'r-1',
        bindingId: 'b-1',
        hostId: null,
        workflow: 'build',
        itemKey: 'pr-7',
        reason: 'start_limit',
        limit,
        reasonText: 'it reached its start limit',
        retryable: true,
      },
    });
    expect(lines).toContain(granted);
    expect(plainRetry(lines)).toEqual([]);
  });
});

test("a run's stop record says a start may be missing when only a trigger file did not read", () => {
  expect(runStopRecordLines(ID, {})).toEqual([]);
  const lines = runStopRecordLines(ID, {
    handOffIncomplete: [{ file: '.archon/triggers/land.yaml', reason: 'bad yaml', fix: 'fix it' }],
  });
  expect(lines[0]).toBe('Its next stage may not have started:');
  expect(lines.slice(1).every(line => line.startsWith('  '))).toBe(true);
});

test("a run's stop record shows the way past its limit, as attention does", () => {
  const limit = {
    name: 'reviews',
    starts: 1,
    granted: 0,
    used: 1,
    bindingId: 'b-1',
    workflow: 'review',
  };
  const recorded = runStopRecordLines(ID, { limit: { ...limit, receiptId: 'r-1' } }).join('\n');
  expect(recorded).toContain('archon start inspect r-1');
  expect(recorded).toContain('archon start retry --start r-1 --binding b-1 --grant');
  // An older stop names no receipt to retry: the by-hand route instead.
  const older = runStopRecordLines(ID, { limit }).join('\n');
  expect(older).toContain('or a start of review by hand');
  expect(older).not.toContain('--grant');
});

describe('messages a rule refused for the same fault', () => {
  type Item = Extract<AttentionQueueItem, { kind: 'refused_start' }>;
  const linesFor = (
    count: number,
    {
      fault = { kind: 'input', input: 'service', field: '/service', problem: 'missing' },
      route,
    }: Pick<Item['start'], 'fault' | 'route'> = { route: { kind: 'resend', messageId: 'm-9' } }
  ) =>
    attentionItemWithoutRunLines({
      project: null,
      priority: false,
      revision: 1,
      labels: {},
      pausedAt: null,
      kind: 'refused_start',
      ref: 'refused-messages:k',
      start: {
        startId: null,
        receiptId: 'r-9',
        bindingId: 'alerts',
        hostId: null,
        workflow: 'incident',
        itemKey: null,
        reason: 'rejected_by_source',
        fault,
        reasonText: refusalReasonText({ reason: 'rejected_by_source', fault }),
        retryable: false,
        route,
      },
      messages: {
        source: 'pager',
        count,
        kept: 0,
        firstReceivedAt: '2026-12-01T10:00:00.000Z',
        lastReceivedAt: '2026-12-02T10:00:00.000Z',
      },
    });

  test('several say how many, which rule, why, when, and the one withdrawal', () => {
    const lines = linesFor(3);
    expect(lines[0]).toBe(
      "3 messages to binding alerts of source pager started nothing (it starts incident): the event was rejected before a start was recorded: input 'service' reads /service, which the message does not have"
    );
    expect(lines[1]).toBe(
      'the first came 2026-12-01T10:00:00.000Z, the last 2026-12-02T10:00:00.000Z'
    );
    expect(lines.join('\n')).toContain('when its sender sends it again with the same id and body');
    expect(lines.join('\n')).toContain(
      'archon start withdraw --start r-9 --binding alerts --same-fault'
    );
    // The entry is no binding's newest start: another start of the binding clears nothing.
    expect(lines.join('\n')).not.toContain('it clears when the binding next starts');
  });

  test('one message, whose source named no field and no route', () => {
    const lines = linesFor(1, { fault: { kind: 'unnamed' } });
    expect(lines[0]).toStartWith('1 message to binding alerts');
    expect(lines[0]).toContain('the source did not say which field');
    expect(lines.join('\n')).toContain('when its source delivers it again');
  });

  test('a refused label add says it stays until it is withdrawn', () => {
    expect(linesFor(1, { route: { kind: 'readd_label', label: 'triage' } }).join('\n')).toContain(
      "remove label 'triage' and add it again; each add is its own event, so the refused one stays"
    );
  });
});

describe('what clears a refused start on its item', () => {
  type Made = { timer?: true; standsAlone?: true; laterRun?: string; workflow?: string };
  const base = {
    project: null,
    priority: false,
    revision: 1,
    labels: {},
    pausedAt: null,
    item: { id: 'i-1', projectKey: 'acme/web', key: 'issue-7' },
  };
  const startMade = (made: Made) => ({
    startId: 's-1',
    receiptId: 'r-1',
    bindingId: 'tick',
    hostId: null,
    workflow: 'triage',
    itemKey: 'issue-7',
    reason: 'workflow_unknown' as const,
    reasonText: 'unknown workflow',
    retryable: true,
    ...made,
  });
  const linesFor = (made: Made) =>
    attentionItemWithoutRunLines({
      ...base,
      kind: 'refused_start',
      ref: 'refused:r-1:tick',
      start: startMade(made),
    }).join('\n');
  const stopLinesFor = (...made: Made[]) =>
    attentionItemWithoutRunLines({
      ...base,
      kind: 'stopped',
      ref: 'stopped:run-1',
      stoppedIn: { runId: 'run-1', workflow: 'plan', outcome: null },
      summary: null,
      refusedStarts: made.map(startMade),
      restart: 'record',
    }).join('\n');

  test("a timer's is replaced by its next tick, a refused one too", () => {
    expect(linesFor({ timer: true })).toContain('a refusal of that start takes its place');
  });

  test("an event's is not cleared by a step", () => {
    const lines = linesFor({ standsAlone: true });
    expect(lines).toContain('this start stays until it is retried');
    expect(lines).not.toContain('this start clears when');
    expect(lines).not.toContain('archon start withdraw');
    expect(linesFor({ standsAlone: true, laterRun: 'run-2' })).toContain(
      'archon start withdraw --start s-1'
    );
  });

  test("a stop does not offer an event's refused start as the step that closes it, and says what answers that start", () => {
    const lines = stopLinesFor({ standsAlone: true });
    expect(lines).toContain('this start stays until it is retried');
    expect(lines).toContain('which closes this stop');
    expect(lines).toContain('archon workflow run --workflow <workflow>');
    expect(stopLinesFor({ standsAlone: true, laterRun: 'run-2' })).toContain(
      'archon start withdraw --start s-1'
    );
    // Another refused start a step does clear is still offered.
    expect(stopLinesFor({ workflow: 'build' }, { standsAlone: true })).toContain(
      'archon workflow run --workflow build'
    );
  });
});

describe('a start its source rejected, listed on its item', () => {
  const linesFor = (
    route?: Extract<AttentionQueueItem, { kind: 'refused_start' }>['start']['route']
  ) =>
    attentionItemWithoutRunLines({
      project: null,
      priority: false,
      revision: 1,
      labels: {},
      pausedAt: null,
      kind: 'refused_start',
      ref: 'refused:r-1:b-1',
      item: { id: 'i-1', projectKey: 'acme/web', key: 'issue-7' },
      start: {
        startId: null,
        receiptId: 'r-1',
        bindingId: 'b-1',
        hostId: null,
        workflow: 'triage',
        itemKey: 'issue-7',
        reason: 'rejected_by_source',
        problem: "Input 'title': missing",
        ...(route === undefined ? {} : { route }),
        reasonText: 'the event was rejected before a start was recorded',
        retryable: false,
      },
    });

  test("names the source's reason", () => {
    expect(linesFor({ kind: 'redeliver', deliveryId: 'd-1' })[0]).toContain(
      "the event was rejected before a start was recorded: Input 'title': missing"
    );
  });

  test.each([
    [{ kind: 'redeliver', deliveryId: 'd-1' } as const, 'or when delivery d-1 is redelivered'],
    [{ kind: 'resend', messageId: 'm-1' } as const, 'or when message m-1 is resent'],
    [{ kind: 'readd_label', label: 'triage' } as const, "or when label 'triage' is added again"],
    [undefined, 'or when its source delivers the event again'],
  ])('clears through its route %p, never a fire', (route, clears) => {
    const lines = linesFor(route);
    expect(lines.join('\n')).toContain(`${clears} and binding b-1 starts it`);
    expect(lines.filter(line => line.includes('fires again'))).toEqual([]);
  });
});
