import { describe, expect, test } from 'bun:test';
import { makeTestWorkflow } from './test-utils';
import { formatDryRunTrace, type DryRunStubValue } from './dry-run';
import { dryRunWorkflow, createDryRunStubScaffold } from './dry-run-test-utils';

describe('dry-run waits', () => {
  test('reports a durable wait as a pause without AI resolution', async () => {
    const workflow = makeTestWorkflow({
      name: 'wait',
      nodes: [{ id: 'delay', wait: { duration_ms: 60_000 } }],
    });

    const result = await dryRunWorkflow({
      workflow,
      stubs: {},
    });

    expect(result.outcome).toBe('paused');
    expect(await createDryRunStubScaffold(workflow)).toEqual({});
    expect(result.trace).toEqual([
      {
        nodeId: 'delay',
        nodeType: 'wait',
        state: 'paused',
        reason: 'durable wait',
      },
    ]);
    expect(result.missingStubs).toEqual([]);
    expect(result.unusedStubs).toEqual([]);
  });

  test('refuses a stub a real time or event wait cannot return, naming what it would return', async () => {
    const time = { duration_ms: 60_000 };
    const until = { until: '2026-01-01T00:00:00Z' };
    const event = { event: 'checks.done', deadline_ms: 5_000 };
    const cases: [wait: object, stub: DryRunStubValue, reason: string][] = [
      [time, { status: 'met', waited_ms: 60_000 }, `'status': Invalid option: expected one of`],
      [time, { status: 'satisfied' }, 'can give {"status":"satisfied","waited_ms":60000}'],
      [time, 'done', 'can give {"status":"satisfied","waited_ms":60000}'],
      [
        time,
        { status: 'satisfied', waited_ms: 60_000, note: 'x' },
        'it would give {"status":"satisfied","waited_ms":60000}',
      ],
      [event, null, 'can give {"status":"expired","waited_ms":5000,"event":"checks.done"}'],
      [time, { status: 'satisfied', waited_ms: 59_999 }, 'must be at least 60000'],
      [time, { status: 'satisfied', waited_ms: 1e300 }, 'must be at least 60000'],
      [time, { status: 'satisfied', waited_ms: 60_000.5 }, '"waited_ms":60000}'],
      [
        time,
        { status: 'expired', waited_ms: 60_000 },
        'it would give {"status":"satisfied","waited_ms":60000}',
      ],
      [
        time,
        { status: 'satisfied', waited_ms: 60_000, event: 'checks.done' },
        'it would give {"status":"satisfied","waited_ms":60000}',
      ],
      [
        time,
        { status: 'satisfied', waited_ms: 60_000, payload: 1 },
        'it would give {"status":"satisfied","waited_ms":60000}',
      ],
      [until, { status: 'expired', waited_ms: 0 }, 'it would give {"status":"satisfied"'],
      [until, { status: 'satisfied', waited_ms: -1 }, 'waited_ms'],
      [
        event,
        { status: 'satisfied', waited_ms: 10 },
        'it would give {"status":"satisfied","waited_ms":10,"event":"checks.done"}',
      ],
      [
        event,
        { status: 'satisfied', waited_ms: 10, event: 'other' },
        'it would give {"status":"satisfied","waited_ms":10,"event":"checks.done"}',
      ],
      [
        event,
        { status: 'expired', waited_ms: 4_999, event: 'checks.done' },
        'must be at least 5000',
      ],
      [
        event,
        { status: 'expired', waited_ms: 5_000, event: 'checks.done', payload: {} },
        'it would give {"status":"expired","waited_ms":5000,"event":"checks.done"}',
      ],
    ];
    for (const [wait, stub, reason] of cases) {
      const result = await dryRunWorkflow({
        workflow: makeTestWorkflow({ name: 'refused', nodes: [{ id: 'hold', wait }] }),
        stubs: { hold: stub },
      });
      expect(result.trace).toMatchObject([
        { nodeId: 'hold', state: 'failed', reason: expect.stringContaining(reason) },
      ]);
      expect(result.unusedStubs).toEqual([]);
    }
  });

  test('settles an until stub the same whether its timestamp is past or to come', async () => {
    for (const until of ['1999-01-01T00:00:00Z', '2999-01-01T00:00:00Z']) {
      const result = await dryRunWorkflow({
        workflow: makeTestWorkflow({ name: 'until', nodes: [{ id: 'hold', wait: { until } }] }),
        stubs: { hold: '{"waited_ms":0,"status":"satisfied"}' },
      });
      expect(result.trace).toMatchObject([
        {
          state: 'stubbed',
          reason: 'completed by stub',
          output: '{"status":"satisfied","waited_ms":0}',
        },
      ]);
    }
  });

  test('a stubbed wait fails on what the real wait refuses to render', async () => {
    const run = async (wait: object) =>
      (
        await dryRunWorkflow({
          workflow: makeTestWorkflow({
            name: 'render',
            nodes: [
              { id: 'plan', prompt: 'plan' },
              { id: 'hold', depends_on: ['plan'], wait },
            ],
          }),
          stubs: { plan: ' ', hold: { status: 'satisfied', waited_ms: 0 } },
        })
      ).trace.at(-1);
    expect(await run({ until: '$plan.output' })).toMatchObject({
      state: 'failed',
      reason: expect.stringContaining("invalid 'until' timestamp after substitution"),
    });
    expect(await run({ event: '$plan.output', deadline_ms: 5 })).toMatchObject({
      state: 'failed',
      reason: "Wait node 'hold' resolved 'event' to an empty string",
    });
  });

  test('a wait ending a loop body takes one stub per iteration', async () => {
    const result = await dryRunWorkflow({
      workflow: makeTestWorkflow({
        name: 'poll',
        nodes: [
          {
            id: 'poll',
            loop_group: {
              max_iterations: 3,
              until_bash: '[ $hold.output.status = satisfied ]',
              nodes: [{ id: 'hold', wait: { event: 'checks.done', deadline_ms: 5 } }],
            },
          },
        ],
      }),
      execCode: true,
      iterationStubs: {
        hold: [
          { status: 'expired', waited_ms: 5, event: 'checks.done' },
          { status: 'satisfied', waited_ms: 1, event: 'checks.done' },
        ],
      },
    });
    expect(
      result.trace.filter(entry => entry.nodeId === 'hold').map(entry => entry.output)
    ).toEqual([
      '{"status":"expired","waited_ms":5,"event":"checks.done"}',
      '{"status":"satisfied","waited_ms":1,"event":"checks.done"}',
    ]);
  });

  test('resolves an attention wait message before pausing', async () => {
    const workflow = makeTestWorkflow({
      name: 'attention-wait',
      nodes: [
        { id: 'probe', bash: 'printf failed' },
        {
          id: 'recover',
          wait: { attention: 'Rerun $probe.output, then resume $INPUTS.run_label.' },
          depends_on: ['probe'],
        },
      ],
      inputs: { run_label: { default: 'this run' } },
    });

    const result = await dryRunWorkflow({
      workflow,
      stubs: { probe: 'e2e-smoke (fail)' },
    });

    expect(result.outcome).toBe('paused');
    expect(result.trace.at(-1)).toMatchObject({
      nodeId: 'recover',
      state: 'paused',
      resolvedText: 'Rerun e2e-smoke (fail), then resume this run.',
    });
  });

  test.each([
    {
      name: 'an unoffered recommendation',
      declaration: {
        recommendation: '$decide.output.recommendation',
      },
      question: 'Merge it?',
      options: [{ id: 'hold' }],
      expected: "'recommendation' names option 'ship', which the wait does not offer",
    },
    {
      name: 'duplicate option ids',
      declaration: {},
      question: 'Merge it?',
      options: [{ id: 'hold' }, { id: 'hold' }],
      expected: "'hold' is declared more than once",
    },
    {
      name: "an option using the reserved 'other' id",
      declaration: { other: true },
      question: 'Merge it?',
      options: [{ id: 'other' }],
      expected: "option id 'other' is reserved when 'other: true' is set",
    },
    {
      name: 'an empty question',
      declaration: {},
      question: '',
      options: [{ id: 'hold' }],
      expected: "resolved 'attention' to an empty message",
    },
  ])(
    'refuses $name with and without an answer stub',
    async ({ declaration, question, options, expected }) => {
      for (const answered of [false, true]) {
        const result = await dryRunWorkflow({
          workflow: makeTestWorkflow({
            name: 'invalid-attention-ask',
            nodes: [
              { id: 'decide', bash: 'unused' },
              {
                id: 'ask',
                depends_on: ['decide'],
                wait: {
                  attention: '$decide.output.question',
                  form: 'select',
                  options: '$decide.output.options',
                  ...declaration,
                },
              },
            ],
          }),
          stubs: {
            decide: {
              question,
              options,
              recommendation: { option: 'ship', why: 'Not offered.' },
            },
            ...(answered ? { ask: { decision: 'hold', text: '' } } : {}),
          },
        });

        expect(result.outcome, `answered=${String(answered)}`).toBe('failed');
        const failure = result.trace.find(entry => entry.state === 'failed');
        expect(failure, `answered=${String(answered)}`).toMatchObject({
          nodeId: 'ask',
          nodeType: 'wait',
          reason: expect.stringContaining(expected),
        });
      }
    }
  );

  test('shows the complete resolved ask when it pauses or is answered', async () => {
    const workflow = makeTestWorkflow({
      name: 'resolved-attention-ask',
      nodes: [
        { id: 'decide', bash: 'unused' },
        {
          id: 'ask',
          depends_on: ['decide'],
          wait: {
            attention: '$decide.output.question',
            form: 'select',
            options: '$decide.output.options',
            recommendation: '$decide.output.recommendation',
            labels: { stage: 'deliver', area: '$decide.output.area' },
            other: true,
          },
        },
      ],
    });
    const decide = {
      question: 'Merge it?',
      options: [{ id: 'merge', label: 'Merge' }],
      recommendation: { option: 'merge', why: 'Review is ready.', confidence: 'high' },
      area: 'delivery',
    };
    const attentionAsk = {
      form: 'select',
      options: [
        { id: 'merge', label: 'Merge' },
        {
          id: 'other',
          label: 'Other',
          does: 'None of these. The answer text says what to do instead.',
        },
      ],
      recommendation: { option: 'merge', why: 'Review is ready.', confidence: 'high' },
      labels: { stage: 'deliver', area: 'delivery' },
      other: true,
    };

    for (const answered of [false, true]) {
      const result = await dryRunWorkflow({
        workflow,
        stubs: {
          decide,
          ...(answered ? { ask: { decision: 'merge', text: 'go' } } : {}),
        },
      });
      expect(result.outcome, `answered=${String(answered)}`).toBe(
        answered ? 'completed' : 'paused'
      );
      expect(result.trace.at(-1), `answered=${String(answered)}`).toMatchObject({
        nodeId: 'ask',
        state: answered ? 'stubbed' : 'paused',
        resolvedText: 'Merge it?',
        attentionAsk,
      });
    }
    expect(formatDryRunTrace(await dryRunWorkflow({ workflow, stubs: { decide } }))).toContain(
      '"area":"delivery"'
    );
  });

  test('keeps opaque option values out of ask previews while returning the chosen value', async () => {
    const value = { token: 'private-option-token' };
    const workflow = makeTestWorkflow({
      name: 'private-option-value',
      nodes: [
        {
          id: 'ask',
          wait: {
            attention: 'Merge it?',
            form: 'select',
            options: [{ id: 'merge', label: 'Merge', value }],
          },
        },
      ],
    });

    for (const answered of [false, true]) {
      const result = await dryRunWorkflow({
        workflow,
        stubs: answered ? { ask: { decision: 'merge', text: '' } } : {},
      });
      const ask = result.trace[0];
      expect(ask.attentionAsk?.options).toEqual([{ id: 'merge', label: 'Merge' }]);
      expect(JSON.stringify(ask.attentionAsk)).not.toContain(value.token);
      if (answered) expect(JSON.parse(ask.output!)).toEqual({ decision: 'merge', text: '', value });
      else expect(formatDryRunTrace(result)).not.toContain(value.token);
    }
  });

  test.each([
    { inputs: undefined, previewed: 'Prior was null.' },
    { inputs: { prior: 'supplied' }, previewed: 'Prior was supplied.' },
  ])(
    'previews an unsupplied result_of input as null, a supplied one as given (%j)',
    async ({ inputs, previewed }) => {
      const result = await dryRunWorkflow({
        workflow: makeTestWorkflow({
          name: 'reader',
          inputs: { prior: { result_of: 'build' } },
          nodes: [{ id: 'recover', wait: { attention: 'Prior was $INPUTS.prior.' } }],
        }),
        ...(inputs ? { inputs } : {}),
      });

      expect(result.outcome).toBe('paused');
      expect(result.trace.at(-1)).toMatchObject({ nodeId: 'recover', resolvedText: previewed });
    }
  );

  test('previews an unsupplied history_of input as an empty list', async () => {
    const result = await dryRunWorkflow({
      workflow: makeTestWorkflow({
        name: 'rounds',
        inputs: { prior: { history_of: 'check', reset_on: 'plan' } },
        nodes: [{ id: 'recover', wait: { attention: 'Rounds were $INPUTS.prior.' } }],
      }),
    });

    expect(result.trace.at(-1)).toMatchObject({
      nodeId: 'recover',
      resolvedText: 'Rounds were [].',
    });
  });

  test('cancel reasons and wait messages keep $ARGUMENTS literal, as a real run renders them', async () => {
    const preview = async (node: Record<string, unknown>): Promise<string | undefined> => {
      const result = await dryRunWorkflow({
        workflow: makeTestWorkflow({
          name: 'literal-arguments',
          nodes: [{ id: 'step', ...node } as never],
        }),
        userMessage: 'secret user text',
      });
      return result.trace.find(entry => entry.nodeId === 'step')?.resolvedText;
    };

    expect(await preview({ cancel: 'Stopped for $ARGUMENTS' })).toBe('Stopped for $ARGUMENTS');
    expect(await preview({ wait: { attention: 'Look at $ARGUMENTS' } })).toBe('Look at $ARGUMENTS');
  });

  test("a question previews the run's id where a real run fills it", async () => {
    const result = await dryRunWorkflow({
      workflow: makeTestWorkflow({
        name: 'question-variables',
        nodes: [{ id: 'ask', wait: { attention: 'See run $WORKFLOW_ID' } }],
      }),
    });
    expect(result.trace.at(-1)?.resolvedText).toBe('See run dry-run');
  });

  test('a stub answers an attention wait and routes on its decision', async () => {
    const workflow = makeTestWorkflow({
      name: 'attention-answer',
      nodes: [
        { id: 'review', wait: { attention: 'Post it?', form: 'approval' } },
        {
          id: 'post',
          bash: 'echo $review.output.text',
          depends_on: ['review'],
          when: "$review.output.decision == 'approve'",
        },
        {
          id: 'stop',
          cancel: 'rejected',
          depends_on: ['review'],
          when: "$review.output.decision == 'reject'",
        },
      ],
    });
    const run = (answer: DryRunStubValue) =>
      dryRunWorkflow({
        workflow,
        stubs: { review: answer, post: 'posted' },
      });

    const approved = await run({ decision: 'approve', text: 'ship it' });
    expect(approved.outcome).toBe('completed');
    expect(approved.trace[0]).toMatchObject({
      nodeId: 'review',
      state: 'stubbed',
      reason: 'answered by stub',
      resolvedText: 'Post it?',
    });

    const rejected = await run({ decision: 'reject', text: '' });
    expect(rejected.outcome).toBe('cancelled');
    expect(rejected.trace.find(step => step.nodeId === 'post')?.state).toBe('skipped');

    const invalid = await run({ decision: 'maybe', text: '' });
    expect(invalid.outcome).toBe('failed');
  });

  test("a stub takes the 'expired' route only of a question with a deadline, and without text", async () => {
    const outcome = async (wait: Record<string, unknown>, text = '') => {
      const { outcome, trace } = await dryRunWorkflow({
        workflow: makeTestWorkflow({
          name: 'attention-deadline',
          nodes: [
            { id: 'ask', wait: { attention: 'Ship it?', ...wait } },
            {
              id: 'remind',
              bash: 'echo reminded',
              depends_on: ['ask'],
              when: "$ask.output.decision == 'expired'",
            },
          ],
        }),
        stubs: { ask: { decision: 'expired', text }, remind: 'reminded' },
      });
      return { outcome, reason: trace[0]?.reason, remind: trace[1]?.state };
    };
    const select = { form: 'select', options: [{ id: 'ship' }] };
    for (const form of [{ form: 'approval' }, select]) {
      expect(await outcome({ ...form, deadline_ms: 1000 })).toMatchObject({
        outcome: 'completed',
        remind: 'stubbed',
      });
      expect(await outcome({ ...form, deadline_ms: 1000 }, 'too late')).toMatchObject({
        outcome: 'failed',
        reason: expect.stringContaining('the engine records that answer without any'),
      });
      expect((await outcome(form)).outcome).toBe('failed');
    }
  });

  test('a stub answer chooses only the options its wait declares', async () => {
    const options = [{ id: 'use-main' }, { id: 'use-dev' }];
    const outcome = async (form: 'select' | 'multi_select', answer: DryRunStubValue) => {
      const result = await dryRunWorkflow({
        workflow: makeTestWorkflow({
          name: 'attention-options',
          nodes: [{ id: 'ask', wait: { attention: 'Which base?', form, options } }],
        }),
        stubs: { ask: answer },
      });
      return { outcome: result.outcome, reason: result.trace[0]?.reason };
    };

    expect((await outcome('select', { decision: 'use-dev', text: '' })).outcome).toBe('completed');
    expect(await outcome('select', { decision: 'unknown', text: '' })).toMatchObject({
      outcome: 'failed',
      reason: expect.stringContaining("does not declare option 'unknown'"),
    });
    expect(
      (await outcome('multi_select', { decisions: ['use-main', 'use-dev'], text: '' })).outcome
    ).toBe('completed');
    expect(await outcome('multi_select', { decisions: [], text: '' })).toMatchObject({
      outcome: 'failed',
      reason: expect.stringContaining('needs at least one option'),
    });
    expect(
      await outcome('multi_select', { decisions: ['use-main', 'use-main'], text: '' })
    ).toMatchObject({ outcome: 'failed', reason: expect.stringContaining('at most once') });
  });

  test("a stub answer to a select wait carries the chosen option's value, as the real wait returns", async () => {
    const result = await dryRunWorkflow({
      workflow: makeTestWorkflow({
        name: 'attention-value',
        nodes: [
          {
            id: 'ask',
            wait: {
              attention: 'Merge it?',
              form: 'select',
              options: [{ id: 'merge', value: { effect: 'merge' } }, { id: 'hold' }],
              recommendation: { option: 'merge', why: 'Review is ready.' },
            },
          },
        ],
      }),
      stubs: { ask: { decision: 'merge', text: '' } },
    });

    expect(result.outcome).toBe('completed');
    expect(JSON.parse(String(result.trace[0]?.output))).toEqual({
      decision: 'merge',
      text: '',
      value: { effect: 'merge' },
    });
  });

  test('validates stub answers against options from simulated upstream output', async () => {
    const run = (options: DryRunStubValue, decision: string) =>
      dryRunWorkflow({
        workflow: makeTestWorkflow({
          name: 'dynamic-attention-options',
          nodes: [
            { id: 'choices', bash: 'unused' },
            {
              id: 'ask',
              depends_on: ['choices'],
              wait: {
                attention: 'Which base?',
                form: 'select',
                options: '$choices.output.options',
              },
            },
          ],
        }),
        stubs: { choices: { options }, ask: { decision, text: '' } },
      });

    expect((await run([{ id: 'use-dev' }], 'use-dev')).outcome).toBe('completed');
    const undeclared = await run([{ id: 'use-dev' }], 'unknown');
    expect(undeclared.outcome).toBe('failed');
    expect(undeclared.trace.at(-1)?.reason).toContain("does not declare option 'unknown'");
    const invalid = await run([{ id: 'duplicate' }, { id: 'duplicate' }], 'duplicate');
    expect(invalid.outcome).toBe('failed');
    expect(invalid.trace.at(-1)?.reason).toContain('not a valid option list');
  });

  test('a failed outer node with the terminal wait id does not suppress a clean body pause', async () => {
    const result = await dryRunWorkflow({
      workflow: makeTestWorkflow({
        name: 'outer-failure',
        nodes: [
          { id: 'pause', prompt: 'Missing stub' },
          {
            id: 'group',
            depends_on: ['pause'],
            trigger_rule: 'all_done',
            loop_group: {
              until_bash: 'exit 1',
              max_iterations: 1,
              nodes: [{ id: 'pause', wait: { attention: 'Please decide' } }],
            },
          },
        ],
      }),
      userMessage: '',
      cwd: process.cwd(),
    });
    expect(result.outcome).toBe('paused');
    expect(result.trace.at(-1)).toMatchObject({ nodeId: 'pause', state: 'paused' });
  });
});

// The wait is the body's sole terminal sink, the one place a loop body may pause.
const suspension = { wait: { attention: 'Please decide' } } as const;
for (const failed of [true, false]) {
  test(`loop-group wait ${failed ? 'yields to a body failure' : 'pauses after a clean body'}`, async () => {
    const workflow = makeTestWorkflow({
      name: 'failure-before-suspension',
      nodes: [
        {
          id: 'group',
          loop_group: {
            until_bash: 'exit 1',
            max_iterations: 2,
            nodes: [
              { id: 'work', prompt: 'Work' },
              {
                id: 'cleanup',
                bash: 'echo cleanup',
                depends_on: ['work'],
                trigger_rule: 'all_done',
              },
              {
                id: 'pause',
                ...suspension,
                depends_on: ['cleanup'],
                trigger_rule: 'all_done',
              },
            ],
          },
        },
      ],
    });
    const result = await dryRunWorkflow({
      workflow,
      userMessage: '',
      cwd: process.cwd(),
      stubs: {
        ...(failed ? {} : { work: 'done' }),
        cleanup: 'cleaned',
      },
    });
    expect(result.outcome).toBe(failed ? 'failed' : 'paused');
    if (failed) {
      expect(
        result.trace.filter(entry => entry.state === 'failed').map(entry => entry.nodeId)
      ).toEqual(['work', 'group']);
      expect(result.trace.some(entry => entry.state === 'paused')).toBe(false);
    } else {
      expect(result.trace.map(entry => entry.nodeId)).toEqual(['work', 'cleanup', 'pause']);
    }
  });
}
