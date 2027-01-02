import { describe, expect, test } from 'bun:test';
import { makeTestComposedWorkflow, makeTestWorkflow } from './test-utils';
import { dryRunWorkflow, useDryRunFiles } from './dry-run-test-utils';

const { commandFiles, temporaryDirectory } = useDryRunFiles();

describe('dry-run loops', () => {
  test('attention and fan-out consumers select their local sequence entry', async () => {
    const workflow = makeTestWorkflow({
      name: 'sequence-consumers',
      nodes: [
        {
          id: 'rounds',
          loop: {
            until_bash: 'out=$finish.output; test "$out" = DONE',
            max_iterations: 2,
            nodes: [
              { id: 'children', workflow: 'other', fan_out: { items: '["a", "b"]' } },
              { id: 'answer', wait: { attention: 'Answer' }, depends_on: ['children'] },
              { id: 'finish', prompt: 'Answer: $answer.output.text', depends_on: ['answer'] },
            ],
          },
        },
      ],
    });
    const cwd = temporaryDirectory();
    const result = await dryRunWorkflow({
      workflow,
      cwd,
      execCode: true,
      iterationStubs: {
        children: [
          ['first-a', 'first-b'],
          ['last-a', 'last-b'],
        ],
        answer: [{ text: 'revise' }, { text: 'accept' }],
        finish: ['continue', 'DONE'],
      },
    });
    expect(result.outcome).toBe('completed');
    expect(
      result.trace.filter(entry => entry.nodeId === 'children').map(entry => entry.output)
    ).toEqual(['["first-a","first-b"]', '["last-a","last-b"]']);
    expect(
      result.trace.filter(entry => entry.nodeId === 'finish').map(entry => entry.resolvedText)
    ).toEqual(['Answer: revise', 'Answer: accept']);
    const invalid = await dryRunWorkflow({
      workflow,
      cwd,
      execCode: true,
      iterationStubs: { children: [['only-one']] },
    });
    expect(invalid.outcome).toBe('failed');
  });
  test('a skipped body node selects by iteration, not its number of visits', async () => {
    const workflow = makeTestWorkflow({
      name: 'sequence-skips',
      nodes: [
        {
          id: 'rounds',
          loop: {
            until_bash: 'out=$finish.output; test "$out" = DONE',
            max_iterations: 3,
            nodes: [
              { id: 'switch', prompt: 'switch' },
              {
                id: 'optional',
                prompt: 'work',
                when: '$switch.output.take == true',
                depends_on: ['switch'],
              },
              {
                id: 'finish',
                prompt: 'finish',
                trigger_rule: 'all_done',
                depends_on: ['optional'],
              },
            ],
          },
        },
      ],
    });
    const result = await dryRunWorkflow({
      workflow,
      cwd: temporaryDirectory(),
      execCode: true,
      iterationStubs: {
        switch: [{ take: true }, { take: false }, { take: true }],
        optional: ['first', 'skipped', 'third'],
        finish: ['continue', 'continue', 'DONE'],
        unused: ['never'],
      },
    });
    expect(result.outcome).toBe('completed');
    expect(
      result.trace.filter(entry => entry.nodeId === 'optional').map(entry => entry.output)
    ).toEqual(['first', undefined, 'third']);
    expect(result.unusedStubs).toEqual(['unused']);
  });

  test('nested groups restart inner sequences on every outer iteration', async () => {
    const workflow = makeTestWorkflow({
      name: 'nested-sequence',
      nodes: [
        {
          id: 'outer',
          loop: {
            until_bash: 'out=$finish.output; test "$out" = OUTER_DONE',
            max_iterations: 2,
            nodes: [
              {
                id: 'inner',
                loop: {
                  until_bash: 'out=$work.output; test "$out" = INNER_DONE',
                  max_iterations: 3,
                  nodes: [{ id: 'work', prompt: 'work' }],
                },
              },
              { id: 'finish', prompt: 'finish', depends_on: ['inner'] },
            ],
          },
        },
      ],
    });
    const result = await dryRunWorkflow({
      workflow,
      cwd: temporaryDirectory(),
      execCode: true,
      iterationStubs: { work: ['first', 'INNER_DONE'], finish: ['continue', 'OUTER_DONE'] },
    });
    expect(result.outcome).toBe('completed');
    expect(
      result.trace.filter(entry => entry.nodeId === 'work').map(entry => entry.output)
    ).toEqual(['first', 'INNER_DONE', 'first', 'INNER_DONE']);
  });

  test('programmatic declarations reject overlap and empty sequences', async () => {
    const workflow = makeTestWorkflow({
      name: 'ambiguous-stubs',
      nodes: [{ id: 'work', prompt: 'work' }],
    });
    await expect(
      dryRunWorkflow({
        workflow,
        stubs: { work: 'static' },
        iterationStubs: { work: ['sequence'] },
      })
    ).rejects.toThrow('both');
    await expect(dryRunWorkflow({ workflow, iterationStubs: { work: [] } })).rejects.toThrow();
  });
  test('until_bash assumes completion and names the unevaluated channel', async () => {
    const result = await dryRunWorkflow({
      workflow: makeTestWorkflow({
        name: 'loop-deterministic',
        nodes: [
          {
            id: 'fix',
            loop: {
              max_iterations: 3,
              until_bash: 'bun run test',
              nodes: [{ id: 'step', prompt: 'work' }],
            },
          },
        ],
      }),
      stubs: { step: 'still working' },
    });

    expect(result.outcome).not.toBe('failed');
    expect(result.trace.at(-1)).toMatchObject({ nodeId: 'fix', state: 'completed' });
    expect(result.trace.at(-1)?.reason).toContain('assumed complete after 1 iteration(s)');
    expect(result.trace.at(-1)?.reason).toContain('until_bash');
  });

  test('completes an exhausted loop under on_exhausted: complete', async () => {
    const group = await dryRunWorkflow({
      workflow: makeTestWorkflow({
        name: 'group-exhausted',
        nodes: [
          {
            id: 'group',
            loop: {
              until_bash: 'false',
              max_iterations: 2,
              on_exhausted: 'complete',
              nodes: [{ id: 'draft', prompt: 'draft' }],
            },
          },
        ],
      }),
      cwd: temporaryDirectory(),
      execCode: true,
      stubs: { draft: 'not yet' },
    });
    expect(group.outcome).toBe('completed');
    expect(group.trace.at(-1)).toMatchObject({
      nodeId: 'group',
      state: 'completed',
      output: 'not yet',
    });
  });

  test.each(['true', 'false'])(
    "a later step reads every field of a group's result, until_bash: %s",
    async until_bash => {
      const group = (id: string, value: string, output_format: object) => ({
        id,
        loop: {
          until_bash,
          max_iterations: 1,
          on_exhausted: 'complete' as const,
          nodes: [{ id: `${id}-body`, bash: `echo '${value}'`, output_format }],
        },
      });
      const result = await dryRunWorkflow({
        workflow: makeTestWorkflow({
          name: 'group-result',
          nodes: [
            group('g', '{"a":1}', {
              type: 'object',
              properties: { a: { type: 'number' }, note: { type: 'string' } },
              required: ['a'],
            }),
            group('none', 'null', { type: 'null' }),
            {
              id: 'read',
              depends_on: ['g', 'none'],
              bash: 'note=$g.output.note; a=$g.output.a; printf "[%s][%s]" "$note" "$a"',
            },
            {
              id: 'listed',
              depends_on: ['g', 'none'],
              runtime: 'bun',
              script:
                "import { outcomes } from 'archon:script';\nconsole.log(JSON.stringify(outcomes().nodes.find(n => n.node_id === 'none')));",
            },
          ],
        }),
        cwd: temporaryDirectory(),
        execCode: true,
      });
      expect(result.outcome).toBe('completed');
      const output = (id: string) => result.trace.find(({ nodeId }) => nodeId === id)?.output;
      expect(output('read')).toBe('[][1]');
      expect(JSON.parse(output('listed') ?? '')).toMatchObject({ output: null });
    }
  );

  test('simulates loop-group body outputs without leaking iteration state', async () => {
    const workflow = makeTestWorkflow({
      name: 'loop-group',
      nodes: [
        {
          id: 'group',
          loop: {
            until_bash: 'true',
            max_iterations: 2,
            nodes: [
              { id: 'draft', prompt: 'draft' },
              { id: 'finish', prompt: 'finish $draft.output', depends_on: ['draft'] },
            ],
          },
        },
      ],
    });
    const result = await dryRunWorkflow({
      workflow,
      stubs: { draft: 'fresh', finish: 'DONE' },
    });

    expect(result.outcome).toBe('completed');
    expect(result.trace.map(entry => entry.nodeId)).toEqual(['draft', 'finish', 'group']);
    expect(result.trace[1]?.resolvedText).toBe('finish fresh');
  });

  {
    const pause = { wait: { attention: 'Review the work' } };
    for (const skipped of [true, false]) {
      test(`loop-group output reads past a ${skipped ? 'skipped' : 'completed'} attention wait`, async () => {
        const workflow = makeTestWorkflow({
          name: 'loop-group-human-sink',
          nodes: [
            {
              id: 'group',
              loop: {
                until_bash: 'true',
                max_iterations: 2,
                nodes: [
                  { id: 'work', prompt: 'work' },
                  {
                    id: 'end',
                    ...pause,
                    depends_on: ['work'],
                    ...(skipped ? { when: "$work.output == 'never'" } : {}),
                  },
                ],
              },
            },
            { id: 'after', prompt: 'Result: $group.output', depends_on: ['group'] },
          ],
        });
        const result = await dryRunWorkflow({
          workflow,
          stubs: {
            work: 'DONE',
            after: 'received',
            ...(!skipped ? { end: { text: 'reviewed' } } : {}),
          },
        });

        expect(result.outcome).toBe('completed');
        expect(result.trace.filter(entry => entry.nodeId === 'work')).toHaveLength(1);
        expect(result.trace.find(entry => entry.nodeId === 'end')?.state).toBe(
          skipped ? 'skipped' : 'stubbed'
        );
        expect(result.trace.find(entry => entry.nodeId === 'group')).toMatchObject({
          state: 'completed',
          output: 'DONE',
          reason: expect.stringContaining('assumed complete after 1 iteration(s)'),
        });
        expect(result.trace.find(entry => entry.nodeId === 'after')?.resolvedText).toBe(
          'Result: DONE'
        );
      });
    }
  }

  test('resolves $LOOP_PREV in body bindings and conditions as a real run does (#3996)', async () => {
    const cwd = commandFiles({
      report: 'previous PR: [$INPUTS.pr_url]',
    });
    const workflow = makeTestWorkflow({
      name: 'loop-prev',
      nodes: [
        {
          id: 'group',
          loop: {
            until_bash: 'false',
            max_iterations: 2,
            nodes: [
              {
                id: 'round',
                prompt: 'round',
                output_format: { type: 'object', properties: { pr_url: { type: 'string' } } },
              },
              {
                id: 'report',
                command: 'report',
                depends_on: ['round'],
                with: { pr_url: '$LOOP_PREV.round.output.pr_url' },
              },
              {
                id: 'followup',
                prompt: 'follow up',
                depends_on: ['round'],
                when: "$LOOP_PREV.round.output.pr_url == 'https://example.test/pr/1'",
              },
            ],
          },
        },
      ],
    });
    const result = await dryRunWorkflow({
      workflow,
      cwd,
      execCode: true,
      stubs: { round: { pr_url: 'https://example.test/pr/1' }, report: 'more', followup: 'ok' },
    });

    const entries = (nodeId: string) => result.trace.filter(entry => entry.nodeId === nodeId);
    expect(entries('report').map(entry => entry.resolvedText)).toEqual([
      'previous PR: []',
      'previous PR: [https://example.test/pr/1]',
    ]);
    expect(entries('followup').map(entry => [entry.iteration, entry.state])).toEqual([
      [1, 'skipped'],
      [2, 'stubbed'],
    ]);
  });

  test('substitutes loop variables into a body command file as a real run does (#3954)', async () => {
    const cwd = commandFiles({
      report: 'previous: [$LOOP_PREV.round.output.pr_url]',
    });
    const workflow = makeTestWorkflow({
      name: 'loop-command',
      nodes: [
        {
          id: 'group',
          loop: {
            until_bash: 'false',
            max_iterations: 2,
            nodes: [
              {
                id: 'round',
                prompt: 'round',
                output_format: { type: 'object', properties: { pr_url: { type: 'string' } } },
              },
              { id: 'report', command: 'report', depends_on: ['round'] },
            ],
          },
        },
      ],
    });
    const result = await dryRunWorkflow({
      workflow,
      cwd,
      execCode: true,
      stubs: { round: { pr_url: 'https://example.test/pr/1' }, report: 'more' },
    });

    expect(
      result.trace.filter(entry => entry.nodeId === 'report').map(entry => entry.resolvedText)
    ).toEqual(['previous: []', 'previous: [https://example.test/pr/1]']);
  });

  test('gives a command body the output of an include it reads (#3972)', async () => {
    const cwd = commandFiles({
      'check-ci': 'Check CI for [$pr.output]',
      'retry-ci': 'Retry CI for [$pr.output]',
    });
    const block = makeTestWorkflow({
      name: 'open-pr',
      nodes: [{ id: 'open', prompt: 'open the pr' }],
    });
    const parent = makeTestWorkflow({
      name: 'deliver',
      nodes: [
        { id: 'pr', include: 'open-pr' },
        { id: 'check', command: 'check-ci', depends_on: ['pr'] },
        {
          id: 'retry',
          depends_on: ['pr'],
          loop: {
            until_bash: 'true',
            max_iterations: 1,
            nodes: [{ id: 'step', command: 'retry-ci' }],
          },
        },
      ],
    });
    const workflow = makeTestComposedWorkflow([block, parent], 'deliver');
    const result = await dryRunWorkflow({
      workflow,
      cwd,
      stubs: { pr__open: 'PR-42', check: 'ok', step: 'DONE' },
    });

    const resolved = (nodeId: string) =>
      result.trace.find(entry => entry.nodeId === nodeId)?.resolvedText;
    expect(resolved('check')).toBe('Check CI for [PR-42]');
    expect(resolved('step')).toBe('Retry CI for [PR-42]');
  });

  test('runs a nested body command file through every enclosing loop scope (#3954)', async () => {
    const cwd = commandFiles({
      polish: 'outer: [$LOOP_PREV.a.output] inner: [$LOOP_PREV.polish.output]',
    });
    const workflow = makeTestWorkflow({
      name: 'nested-loop-command',
      nodes: [
        {
          id: 'outer',
          loop: {
            until_bash: 'false',
            max_iterations: 2,
            nodes: [
              { id: 'a', prompt: 'produce a' },
              {
                id: 'inner',
                depends_on: ['a'],
                loop: {
                  until_bash: 'true',
                  max_iterations: 1,
                  nodes: [{ id: 'polish', command: 'polish' }],
                },
              },
            ],
          },
        },
      ],
    });
    const result = await dryRunWorkflow({
      workflow,
      cwd,
      execCode: true,
      stubs: { a: 'A-OUT', polish: 'DONE' },
    });

    // The inner group ends on its first iteration, so its own ref is empty; the outer
    // group's check never passes and it runs both iterations.
    expect(
      result.trace.filter(entry => entry.nodeId === 'polish').map(entry => entry.resolvedText)
    ).toEqual(['outer: [] inner: []', 'outer: [A-OUT] inner: []']);
  });
});
