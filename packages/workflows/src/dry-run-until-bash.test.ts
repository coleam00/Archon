// @archon-test-isolated
// @archon-test-windows
import { describe, expect, test } from 'bun:test';
import { readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { formatDryRunTrace } from './dry-run';
import { makeTestWorkflow } from './test-utils';
import { dryRunWorkflow, useDryRunFiles } from './dry-run-test-utils';
import { nodeOutcomesListingSchema } from './schemas/node-outcomes';
import { nodeArtifactsListingSchema } from './schemas/node-artifact';
import { processHasExited } from '@archon/paths/test-utils';

const { temporaryDirectory } = useDryRunFiles();
const verdictSchema = {
  type: 'object',
  properties: { done: { type: 'boolean' }, note: { type: 'string' } },
  required: ['done', 'note'],
};

describe('dry-run until_bash', () => {
  // One case per channel, varying the read form and the stub mode between them.
  test.each([
    { defaultStubs: false, channel: 'LOOP_PREV_OUTPUT', read: 'value="${LOOP_PREV_OUTPUT:-}"' },
    {
      defaultStubs: true,
      channel: 'TYPED_ARTIFACTS_FILE',
      read: 'value=$(printenv TYPED_ARTIFACTS_FILE)',
    },
    {
      defaultStubs: false,
      channel: 'NODE_OUTCOMES_FILE',
      read: 'value=$(printenv NODE_OUTCOMES_FILE)',
    },
  ])('native environment reads cannot accept generated probe data: %j', async options => {
    const cwd = temporaryDirectory();
    const until_bash = `printf probe >> invoked; ${options.read}; test -n "$value"`;
    const workflow = makeTestWorkflow({
      name: 'native-generated',
      nodes: [
        options.channel === 'LOOP_PREV_OUTPUT'
          ? {
              id: 'verdict',
              trigger_rule: 'all_done',
              loop: { prompt: 'review', max_iterations: 2, until_bash },
            }
          : {
              id: 'rounds',
              loop_group: {
                max_iterations: 2,
                until_bash,
                nodes: [
                  {
                    id: 'verdict',
                    prompt: 'review',
                    trigger_rule: 'all_done',
                    output_type: 'judgment',
                  },
                ],
              },
            },
      ],
    });
    const generated = await dryRunWorkflow({
      cwd,
      execCode: true,
      defaultStubs: options.defaultStubs,
      workflow,
    });
    expect(generated.outcome).toBe('failed');
    expect(readFileSync(join(cwd, 'invoked'), 'utf8')).toBe('probeprobe');
    const authored = await dryRunWorkflow({
      cwd,
      execCode: true,
      workflow,
      stubs: { verdict: 'authored' },
    });
    expect(authored.outcome).toBe('completed');
    expect(readFileSync(join(cwd, 'invoked'), 'utf8')).toBe(
      options.channel === 'LOOP_PREV_OUTPUT' ? 'probeprobeprobeprobe' : 'probeprobeprobe'
    );
  });

  test.each(process.platform === 'win32' ? [] : ['success', 'signal', 'timeout'])(
    'probe children end before storage release on %s',
    async exit => {
      const cwd = temporaryDirectory();
      const ending =
        exit === 'success' ? 'exit 0' : exit === 'signal' ? 'kill -TERM $$' : 'while :; do :; done';
      let pid: number | undefined;
      try {
        const result = await dryRunWorkflow({
          cwd,
          execCode: true,
          workflow: makeTestWorkflow({
            name: 'probe-children',
            nodes: [
              {
                id: 'review',
                timeout: exit === 'timeout' ? 100 : 5000,
                loop: {
                  prompt: 'review',
                  max_iterations: 1,
                  until_bash: `(printf ready > started; while :; do :; done) </dev/null >/dev/null 2>&1 &
printf '%s' "$!" > child-pid
while ! test -f started; do :; done
${ending}`,
                },
              },
            ],
          }),
          stubs: { review: 'authored' },
        });
        pid = Number(readFileSync(join(cwd, 'child-pid'), 'utf8'));
        expect(pid).toBeGreaterThan(0);
        expect(result.outcome).toBe(exit === 'success' ? 'completed' : 'failed');
        expect(processHasExited(pid)).toBe(true);
      } finally {
        if (pid === undefined && existsSync(join(cwd, 'child-pid')))
          pid = Number(readFileSync(join(cwd, 'child-pid'), 'utf8'));
        if (pid !== undefined && !processHasExited(pid)) process.kill(pid, 'SIGKILL');
      }
    }
  );

  test.each([
    ['whole', 'value=$verdict.output; exit 0', ''],
    ['prior-whole', 'value=$LOOP_PREV.verdict.output; exit 7', 'probe'],
    ['prior-field', 'value=$LOOP_PREV.verdict.output.done; exit 7', 'probe'],
  ])('generated verdicts cannot enter the %s probe channel', async (_channel, code, marker) => {
    const cwd = temporaryDirectory();
    const result = await dryRunWorkflow({
      cwd,
      execCode: true,
      defaultStubs: true,
      workflow: makeTestWorkflow({
        name: 'placeholder-channels',
        nodes: [
          {
            id: 'rounds',
            loop_group: {
              max_iterations: 2,
              on_exhausted: 'complete',
              until_bash: `printf probe >> invoked; ${code}`,
              nodes: [
                {
                  id: 'verdict',
                  prompt: 'review',
                  output_format: verdictSchema,
                  output_type: 'judgment',
                },
              ],
            },
          },
        ],
      }),
    });
    expect(result.outcome).toBe('failed');
    expect(existsSync(join(cwd, 'invoked')) ? readFileSync(join(cwd, 'invoked'), 'utf8') : '').toBe(
      marker
    );
  });

  test('a generated completion field cannot bypass an enabled probe', async () => {
    const cwd = temporaryDirectory();
    const result = await dryRunWorkflow({
      cwd,
      execCode: true,
      defaultStubs: true,
      workflow: makeTestWorkflow({
        name: 'generated-field',
        nodes: [
          {
            id: 'review',
            output_format: verdictSchema,
            loop: {
              prompt: 'review',
              max_iterations: 2,
              until_field: 'done',
              until_bash: 'touch probe',
            },
          },
        ],
      }),
    });
    expect(result.outcome).toBe('failed');
    expect(existsSync(join(cwd, 'probe'))).toBe(false);
  });

  test('configured environment preserves input and engine ownership', async () => {
    const cwd = temporaryDirectory();
    const result = await dryRunWorkflow({
      cwd,
      execCode: true,
      inputs: { label: 'bound' },
      config: {
        assistant: undefined,
        assistants: { claude: {}, codex: {} },
        commands: {},
        envVars: { INPUTS_LABEL: 'shadow', WORKFLOW_ID: 'shadow', PWD: 'shadow' },
      },
      workflow: makeTestWorkflow({
        name: 'probe-env',
        inputs: { label: { required: true } },
        nodes: [
          {
            id: 'review',
            loop: {
              prompt: 'review',
              max_iterations: 1,
              until_bash:
                'test "$PWD" != shadow || exit 7; printf "%s %s" "$INPUTS_LABEL" "$WORKFLOW_ID" > environment',
            },
          },
        ],
      }),
      stubs: { review: 'continue' },
    });
    expect(result.outcome).toBe('completed');
    expect(readFileSync(join(cwd, 'environment'), 'utf8')).toBe('bound dry-run');
  });

  // Only a signalled probe fails with its stderr in the result, and a Windows probe has no
  // observable signal death (see the other `signal` cases).
  test.skipIf(process.platform === 'win32')(
    'a signalled probe reports its stderr without configured credentials',
    async () => {
      const protectedValue = 'private-account-value';
      const result = await dryRunWorkflow({
        cwd: temporaryDirectory(),
        execCode: true,
        config: {
          assistant: undefined,
          assistants: { claude: {}, codex: {} },
          commands: {},
          envVars: { ACCOUNT: protectedValue },
          protectedEnvKeys: ['ACCOUNT'],
          protectedCredentialValues: [protectedValue],
        },
        workflow: makeTestWorkflow({
          name: 'probe-credential',
          nodes: [
            {
              id: 'review',
              loop: {
                prompt: 'review',
                max_iterations: 2,
                on_exhausted: 'complete',
                until_bash: 'printf "public-marker %s" "$ACCOUNT" >&2; kill -TERM $$',
              },
            },
          ],
        }),
        stubs: { review: 'continue' },
      });
      expect(result.outcome).toBe('failed');
      expect(JSON.stringify(result)).toContain('public-marker');
      expect(JSON.stringify(result)).not.toContain(protectedValue);
    }
  );

  test.each(['fail', 'pause'] as const)('body %s prevents any completion probe', async outcome => {
    const cwd = temporaryDirectory();
    const result = await dryRunWorkflow({
      cwd,
      execCode: true,
      workflow: makeTestWorkflow({
        name: 'body-failure',
        nodes: [
          {
            id: 'rounds',
            loop_group: {
              max_iterations: 3,
              on_exhausted: 'complete',
              until_bash: 'touch probe',
              nodes:
                outcome === 'fail'
                  ? [{ id: 'work', bash: 'exit 9' }]
                  : [{ id: 'ask', wait: { attention: 'Answer' } }],
            },
          },
        ],
      }),
    });
    expect(result.outcome).toBe(outcome === 'fail' ? 'failed' : 'paused');
    expect(existsSync(join(cwd, 'probe'))).toBe(false);
  });

  test('probe observations are readable, iteration-qualified and immutable', async () => {
    const cwd = temporaryDirectory();
    const result = await dryRunWorkflow({
      cwd,
      execCode: true,
      workflow: makeTestWorkflow({
        name: 'observations',
        nodes: [
          {
            id: 'rounds',
            loop_group: {
              max_iterations: 3,
              until_bash:
                'if test -f first-typed; then cmp "$(cat first-typed)" typed-0.json || exit 7; cmp "$(cat first-outcomes)" outcomes-0.json || exit 7; else printf "%s" "$TYPED_ARTIFACTS_FILE" > first-typed; printf "%s" "$NODE_OUTCOMES_FILE" > first-outcomes; fi; cp "$TYPED_ARTIFACTS_FILE" "typed-$(ls typed-* 2>/dev/null | wc -l | tr -d \' \').json"; cp "$NODE_OUTCOMES_FILE" "outcomes-$(ls outcomes-* 2>/dev/null | wc -l | tr -d \' \').json"; done=$verdict.output.done; test "$done" = true',
              nodes: [
                {
                  id: 'verdict',
                  prompt: 'review',
                  output_format: verdictSchema,
                  output_type: 'judgment',
                },
              ],
            },
          },
        ],
      }),
      iterationStubs: {
        verdict: [
          { done: false, note: 'revise' },
          { done: true, note: 'accepted' },
        ],
      },
    });
    expect(result.outcome).toBe('completed');
    const first = nodeOutcomesListingSchema.parse(
      JSON.parse(readFileSync(join(cwd, 'outcomes-0.json'), 'utf8'))
    );
    const second = nodeOutcomesListingSchema.parse(
      JSON.parse(readFileSync(join(cwd, 'outcomes-1.json'), 'utf8'))
    );
    expect(first.nodes).toEqual([
      {
        node_id: 'rounds',
        state: 'running',
      },
      {
        node_id: 'rounds.verdict',
        state: 'completed',
        loop_group_path: [{ groupId: 'rounds', iteration: 1 }],
        output: { done: false, note: 'revise' },
      },
    ]);
    expect(second.nodes).toHaveLength(3);
    expect(second.nodes.map(node => node.node_id)).toEqual([
      'rounds',
      'rounds.verdict',
      'rounds.verdict',
    ]);
    const typed = nodeArtifactsListingSchema.parse(
      JSON.parse(readFileSync(join(cwd, 'typed-1.json'), 'utf8'))
    );
    expect(typed.runId).toBe('dry-run');
    expect(typed.artifactsByType.judgment?.map(entry => entry.loopGroupPath)).toEqual([
      [{ groupId: 'rounds', iteration: 1 }],
      [{ groupId: 'rounds', iteration: 2 }],
    ]);
    for (const file of ['first-typed', 'first-outcomes']) {
      expect(existsSync(readFileSync(join(cwd, file), 'utf8'))).toBe(false);
    }
  });

  test('probes resolve previous body snapshots, protected inputs and shell-safe values', async () => {
    const cwd = temporaryDirectory();
    const note = 'quoted \' " $(touch injected) ; &';
    const result = await dryRunWorkflow({
      cwd,
      execCode: true,
      inputs: { label: note },
      workflow: makeTestWorkflow({
        name: 'probe-context',
        inputs: { label: { required: true } },
        nodes: [
          {
            id: 'rounds',
            loop_group: {
              max_iterations: 3,
              until_bash:
                'printf "%s\\n" $LOOP_PREV.verdict.output.note >> prior; test $verdict.output.note = "$INPUTS_LABEL" || exit 7; done=$verdict.output.done; test "$done" = true',
              nodes: [{ id: 'verdict', prompt: 'review', output_format: verdictSchema }],
            },
          },
        ],
      }),
      iterationStubs: {
        verdict: [
          { done: false, note },
          { done: true, note },
        ],
      },
    });
    expect(result.outcome).toBe('completed');
    expect(readFileSync(join(cwd, 'prior'), 'utf8')).toBe(`\n${note}\n`);
    expect(existsSync(join(cwd, 'injected'))).toBe(false);
  });

  test('schema-valid sequences suppress executable bodies but not enabled probes', async () => {
    const cwd = temporaryDirectory();
    const result = await dryRunWorkflow({
      cwd,
      execCode: true,
      workflow: makeTestWorkflow({
        name: 'stubbed-body',
        nodes: [
          {
            id: 'rounds',
            loop_group: {
              max_iterations: 3,
              until_bash: 'touch probe; done=$verdict.output.done; test "$done" = true',
              nodes: [{ id: 'verdict', bash: 'touch body; exit 9', output_format: verdictSchema }],
            },
          },
        ],
      }),
      iterationStubs: {
        verdict: [
          { done: false, note: 'revise' },
          { done: true, note: 'accepted' },
        ],
      },
    });
    expect(result.outcome).toBe('completed');
    expect(existsSync(join(cwd, 'body'))).toBe(false);
    expect(existsSync(join(cwd, 'probe'))).toBe(true);
  });

  test('a satisfied field channel short-circuits the probe', async () => {
    const cwd = temporaryDirectory();
    const result = await dryRunWorkflow({
      cwd,
      execCode: true,
      workflow: makeTestWorkflow({
        name: 'short-circuit',
        nodes: [
          {
            id: 'review',
            output_format: verdictSchema,
            loop: {
              prompt: 'review',
              max_iterations: 3,
              until_bash: 'touch probe',
              until_field: 'done',
            },
          },
        ],
      }),
      stubs: { review: { done: true, note: 'accepted' } },
    });
    expect(result.outcome).toBe('completed');
    expect(existsSync(join(cwd, 'probe'))).toBe(false);
  });

  test.each(
    process.platform === 'win32'
      ? (['missing-reference', 'timeout'] as const)
      : (['missing-reference', 'timeout', 'signal'] as const)
  )('a fatal %s does not become exhaustion success', async kind => {
    const cwd = temporaryDirectory();
    const code =
      kind === 'missing-reference'
        ? 'test $absent.output = true'
        : kind === 'timeout'
          ? 'printf started >> invoked; sleep 1'
          : 'printf started >> invoked; kill -TERM $$';
    const result = await dryRunWorkflow({
      cwd,
      execCode: true,
      workflow: makeTestWorkflow({
        name: 'fatal-probe',
        nodes: [
          {
            id: 'review',
            ...(kind === 'timeout' ? { timeout: 200 } : {}),
            loop: {
              prompt: 'review',
              max_iterations: 3,
              on_exhausted: 'complete',
              until_bash: code,
            },
          },
        ],
      }),
      stubs: { review: 'continue' },
    });
    expect(result.outcome).toBe('failed');
    // Only the signal case needs proof the probe ran: the probe itself sends the signal. A
    // timeout fails the run whether or not the shell got to its first line within 200 ms,
    // which a slow shell start (Windows) does not.
    if (kind === 'signal') expect(readFileSync(join(cwd, 'invoked'), 'utf8')).toBe('started');
  });

  test('uses current body output and real exit status across iterations', async () => {
    const cwd = temporaryDirectory();
    const result = await dryRunWorkflow({
      cwd,
      execCode: true,
      workflow: makeTestWorkflow({
        name: 'probe-group',
        nodes: [
          {
            id: 'rounds',
            loop_group: {
              max_iterations: 4,
              until_bash:
                'printf "probe\\n" >> probes; done=$verdict.output.done; test "$done" = true',
              nodes: [{ id: 'verdict', prompt: 'review', output_format: verdictSchema }],
            },
          },
          { id: 'after', prompt: 'final $rounds.output', depends_on: ['rounds'] },
        ],
      }),
      iterationStubs: {
        verdict: [
          { done: false, note: 'revise' },
          { done: true, note: 'accepted' },
        ],
      },
      stubs: { after: 'received' },
    });
    expect(result.outcome).toBe('completed');
    expect(
      result.trace.filter(entry => entry.nodeId === 'verdict').map(entry => entry.output)
    ).toEqual(['{"done":false,"note":"revise"}', '{"done":true,"note":"accepted"}']);
    expect(readFileSync(join(cwd, 'probes'), 'utf8')).toBe('probe\nprobe\n');
    expect(result.trace.at(-1)?.resolvedText).toContain('accepted');
  });

  test('execution left off never invokes a probe', async () => {
    const cwd = temporaryDirectory();
    const result = await dryRunWorkflow({
      cwd,
      workflow: makeTestWorkflow({
        name: 'disabled-probe',
        nodes: [
          {
            id: 'review',
            loop: {
              prompt: 'review',
              max_iterations: 3,
              until_bash: 'touch probe; exit 7',
            },
          },
        ],
      }),
      stubs: { review: 'continue' },
    });
    expect(result.outcome).toBe('completed');
    expect(existsSync(join(cwd, 'probe'))).toBe(false);
  });

  test.each(['fail', 'complete'] as const)(
    'single-node probes honor the cap and on_exhausted: %s',
    async onExhausted => {
      const cwd = temporaryDirectory();
      const result = await dryRunWorkflow({
        cwd,
        execCode: true,
        workflow: makeTestWorkflow({
          name: 'probe-cap',
          nodes: [
            {
              id: 'review',
              loop: {
                prompt: 'review',
                max_iterations: 3,
                ...(onExhausted === 'complete' ? { on_exhausted: onExhausted } : {}),
                until_bash: 'printf "%s\\n" "$LOOP_PREV_OUTPUT" >> previous; exit 7',
              },
            },
          ],
        }),
        iterationStubs: { review: ['first', 'second', 'last'] },
      });
      expect(result.outcome).toBe(onExhausted === 'complete' ? 'completed' : 'failed');
      expect(readFileSync(join(cwd, 'previous'), 'utf8')).toBe('\nfirst\nsecond\n');
      if (onExhausted === 'complete') expect(result.trace.at(-1)?.output).toBe('last');
    }
  );

  describe('a check that never passed', () => {
    const exhaust = (
      kind: 'loop' | 'loop_group',
      until_bash: string,
      options: { complete?: boolean; envVars?: Record<string, string> } = {}
    ) => {
      const control = {
        max_iterations: 2,
        until_bash,
        ...(options.complete ? { on_exhausted: 'complete' as const } : {}),
      };
      return dryRunWorkflow({
        cwd: temporaryDirectory(),
        execCode: true,
        config: {
          assistant: undefined,
          assistants: { claude: {}, codex: {} },
          commands: {},
          envVars: options.envVars ?? {},
          protectedEnvKeys: Object.keys(options.envVars ?? {}),
          protectedCredentialValues: Object.values(options.envVars ?? {}),
        },
        workflow: makeTestWorkflow({
          name: 'unpassed-check',
          nodes: [
            kind === 'loop'
              ? { id: 'work', loop: { prompt: 'review', ...control } }
              : { id: 'work', loop_group: { ...control, nodes: [{ id: 'draft', prompt: 'd' }] } },
          ],
        }),
        stubs: kind === 'loop' ? { work: 'continue' } : { draft: 'continue' },
      });
    };

    test.each([
      ['loop', false],
      ['loop', true],
      ['loop_group', false],
      ['loop_group', true],
    ] as const)(
      'shows its exit code and output on a %s, on_exhausted complete: %s',
      async (kind, complete) => {
        const result = await exhaust(kind, 'echo "REFUSED: probe" >&2; no-such-command-xyz', {
          complete,
        });
        expect(result.outcome).toBe(complete ? 'completed' : 'failed');
        const entry = result.trace.at(-1);
        expect(entry?.reason).toContain("max iterations (2) without a passing 'until_bash' check");
        expect(entry?.reason).toEndWith('(until_bash last exited 127)');
        expect(entry?.lastCheck?.exitCode).toBe(127);
        for (const shown of [entry?.lastCheck?.diagnostic, formatDryRunTrace(result)]) {
          expect(shown).toContain(`Node 'work' ${kind}.until_bash failed [exit 127]`);
          expect(shown).toContain('REFUSED: probe');
          expect(shown).toContain('no-such-command-xyz: command not found');
        }
      }
    );

    test('masks credentials and caps what it printed', async () => {
      const secret = 'synthetic-check-credential';
      const result = await exhaust(
        'loop',
        'printf "%09000d out=%s" 0 "$ACCOUNT"; printf "%09000d err=%s" 0 "$ACCOUNT" >&2; exit 3',
        { envVars: { ACCOUNT: secret } }
      );
      const diagnostic = result.trace[0]?.lastCheck?.diagnostic ?? '';
      expect(diagnostic).toContain('err=[REDACTED]');
      expect(diagnostic).toContain('out=[REDACTED]');
      expect(diagnostic.length).toBeLessThan(2500);
      expect(JSON.stringify(result)).not.toContain(secret);
      expect(formatDryRunTrace(result)).not.toContain(secret);
    });

    test('reports the last round, also when the check printed nothing', async () => {
      const result = await exhaust(
        'loop',
        'if test -f seen; then exit 5; fi; touch seen; echo first-round; exit 4'
      );
      expect(result.trace[0]?.lastCheck?.exitCode).toBe(5);
      expect(result.trace[0]?.lastCheck?.diagnostic).toEndWith(': no diagnostic output');
    });

    test('stays out of the trace once a later round passes', async () => {
      const result = await exhaust('loop', 'test -f seen || { touch seen; echo not-yet; exit 4; }');
      expect(result.trace[0]?.reason).toBe('until_bash completed after 2 iteration(s)');
      expect(result.trace[0]).not.toHaveProperty('lastCheck');
      expect(formatDryRunTrace(result)).not.toContain('not-yet');
    });
  });
});
