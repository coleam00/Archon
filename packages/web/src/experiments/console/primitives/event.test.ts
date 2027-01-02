import { describe, test, expect } from 'bun:test';
import {
  toRunEvent,
  countTerminalNodes,
  foldNodeRuns,
  slotWaitText,
  type CostScope,
  type RunEvent,
  type RunNodeState,
} from './event';

type Raw = Parameters<typeof toRunEvent>[0];

function raw(over: Partial<Raw> & { event_type: string }): Raw {
  return {
    id: 'e1',
    workflow_run_id: 'r1',
    step_index: null,
    step_name: 'node-a',
    data: {},
    created_at: '2026-06-05T10:00:00Z',
    ...over,
  };
}

describe('toRunEvent — base mapping', () => {
  test.each([undefined, 'old failure'])(
    'workflow_resumed labels optional error evidence (%s)',
    error => {
      expect(
        toRunEvent(raw({ event_type: 'workflow_resumed', data: error ? { error } : {} }))
      ).toMatchObject({
        kind: 'system',
        label: error ? 'Workflow resumed (prior error cleared)' : 'Workflow resumed',
        detail: error ?? '',
      });
    }
  );

  test.each(['workflow_cleanup_warning', 'workflow_cancelled'])(
    '%s warnings are visible text and preserve every inspection instruction',
    event_type => {
      const warnings = [
        'Output is still held outside the process group; it was not signalled. Use lsof on the checkout.',
        `Retain the checkout and inspect it before retrying abandonment. ${'More detail. '.repeat(30)}`,
      ];
      expect(toRunEvent(raw({ event_type, data: { warnings } }))).toMatchObject({
        kind: 'text',
        content: `⚠️ Workflow cleanup warnings:\n${warnings.map(w => `- ${w}`).join('\n')}`,
      });
    }
  );

  test('maps id, runId, timestamp, nodeId from the row', () => {
    const e = toRunEvent(raw({ event_type: 'node_started', step_name: 'plan' }));
    expect(e.id).toBe('e1');
    expect(e.runId).toBe('r1');
    expect(e.timestamp).toBe('2026-06-05T10:00:00Z');
    expect(e.nodeId).toBe('plan');
  });
});

describe('toRunEvent — node transitions', () => {
  test('a bash node carries its stdout; an AI node does not, its messages already show it', () => {
    const completed = (type: string) =>
      toRunEvent(
        raw({ event_type: 'node_completed', data: { type, node_output: 'hello', duration_ms: 1 } })
      );
    expect(completed('bash')).toMatchObject({ output: { text: 'hello', truncated: false } });
    expect(completed('script')).toMatchObject({ output: { text: 'hello' } });
    expect(completed('prompt')).toMatchObject({ output: null });
  });

  test('a recorded answer is visible text naming the choice, not a raw system payload', () => {
    const e = toRunEvent(
      raw({
        event_type: 'wait_answered',
        data: { via: 'web', answer: { decision: 'use-dev', text: 'dev is fine' } },
      })
    );
    expect(e.kind).toBe('text');
    if (e.kind !== 'text') throw new Error('unreachable');
    expect(e.content).toContain('use-dev');
    expect(e.content).toContain('dev is fine');
  });

  test('a request to do steps again is visible text, in the words the server gives', () => {
    const rerun_text = 'checks and what depends on it, asked by operator ops via cli: CI was flaky';
    const e = toRunEvent(raw({ event_type: 'workflow_rerun_requested', rerun_text }));
    if (e.kind !== 'text') throw new Error('expected text');
    expect(e.content).toContain(rerun_text);
  });

  test('nodeName prefers data.name, falling back to step_name', () => {
    const named = toRunEvent(
      raw({ event_type: 'node_started', step_name: 'plan', data: { name: 'Plan the work' } })
    );
    if (named.kind !== 'node_transition') throw new Error('unreachable');
    expect(named.nodeName).toBe('Plan the work');

    const unnamed = toRunEvent(raw({ event_type: 'node_started', step_name: 'plan' }));
    if (unnamed.kind !== 'node_transition') throw new Error('unreachable');
    expect(unnamed.nodeName).toBe('plan');
  });
});

describe('toRunEvent — tokens', () => {
  test.each([
    { input: 12000, output: 300, cacheRead: 8000, cacheWrite: 1000, total: 12300, cost: 0.04 },
    { input: 0, output: 0 },
  ])('retains gross input and output without cache sums or defaults: %j', tokens => {
    const event = toRunEvent(raw({ event_type: 'node_completed', data: { tokens } }));
    if (event.kind !== 'node_transition') throw new Error('unreachable');
    expect(event.tokens).toEqual({ input: tokens.input, output: tokens.output });
  });

  test.each([{}, { tokens: null }, { cost_usd: 0.04, num_turns: 2 }])(
    'absent and pre-token payloads keep tokens null: %j',
    data => {
      expect(toRunEvent(raw({ event_type: 'node_completed', data }))).toMatchObject({
        tokens: null,
      });
    }
  );

  test.each(['12000', {}, { input: 12000 }, { input: '12000', output: 300 }])(
    'malformed token payloads are not displayed: %j',
    tokens => {
      expect(toRunEvent(raw({ event_type: 'node_completed', data: { tokens } }))).toMatchObject({
        tokens: null,
      });
    }
  );

  test('only the latest completed transition owns displayed tokens', () => {
    const old = toRunEvent(
      raw({ event_type: 'node_completed', data: { tokens: { input: 900, output: 90 } } })
    );
    const tokens = { input: 12000, output: 300 };
    const completed = toRunEvent(raw({ event_type: 'node_completed', data: { tokens } }));
    const skipped = toRunEvent(raw({ event_type: 'node_skipped_prior_success' }));
    for (const state of ['pending', 'running', 'completed', 'failed', 'skipped'] as const) {
      const [run] = foldNodeRuns([old, completed, skipped], [{ node_id: 'node-a', state }]);
      expect(run?.tokens).toEqual(state === 'completed' ? tokens : null);
    }
    const legacy = toRunEvent(raw({ event_type: 'node_completed' }));
    expect(
      foldNodeRuns([old, legacy], [{ node_id: 'node-a', state: 'completed' }])[0]?.tokens
    ).toBeNull();
  });
});

describe('toRunEvent — tool calls (regression guard)', () => {
  test('integration operations retain target, producer and result without interpreting their policy', () => {
    const result = { ok: true, result: { observation: 'red' } };
    const event = toRunEvent(
      raw({
        event_type: 'integration_operation',
        data: {
          integration: 'example',
          operation: 'inspect',
          operationId: 'operation-42',
          target: { id: 'item-7' },
          plugin: { name: 'sample', version: '1' },
          result,
          durationMs: 5,
        },
      })
    );
    expect(event).toMatchObject({
      kind: 'tool_call',
      tool: 'example.inspect',
      args: {
        operationId: 'operation-42',
        target: { id: 'item-7' },
        plugin: { name: 'sample', version: '1' },
        result,
      },
      result: { ok: true, durationMs: 5 },
    });
  });

  test('integration failure exposes its structured diagnostic', () => {
    const event = toRunEvent(
      raw({
        event_type: 'integration_operation',
        data: {
          integration: 'example',
          operation: 'inspect',
          result: { ok: false, error: { message: 'No credential configured' } },
        },
      })
    );
    expect(event).toMatchObject({ result: { ok: false, message: 'No credential configured' } });
  });

  test('a refused attempt the forge host waits out says when it resends', () => {
    const limitWait = { until: '2026-12-09T12:30:02.000Z' };
    const event = toRunEvent(
      raw({
        event_type: 'integration_operation',
        data: {
          integration: 'forge',
          operation: 'pr.merge',
          result: {
            ok: false,
            error: { kind: 'rate_limited', message: 'API rate limit exceeded' },
          },
          limitWait,
        },
      })
    );
    expect(event).toMatchObject({
      args: { limitWait },
      result: { ok: false, message: 'Rate limited; the host resends at 2026-12-09T12:30:02.000Z' },
    });
  });
});

describe('toRunEvent — approvals (server writes approval_requested/approval_received)', () => {
  test('approval_requested → pending approval with the prompt', () => {
    const e = toRunEvent(
      raw({ event_type: 'approval_requested', data: { message: 'Review the plan?' } })
    );
    expect(e.kind).toBe('approval');
    if (e.kind !== 'approval') throw new Error('unreachable');
    expect(e.prompt).toBe('Review the plan?');
    expect(e.resolution).toBeNull();
  });

  test('approval_received approved → approved resolution with comment', () => {
    const e = toRunEvent(
      raw({ event_type: 'approval_received', data: { decision: 'approved', comment: 'ship it' } })
    );
    if (e.kind !== 'approval') throw new Error('unreachable');
    expect(e.resolution).toEqual({
      kind: 'approved',
      at: '2026-06-05T10:00:00Z',
      comment: 'ship it',
    });
  });

  test('approval_received rejected → rejected resolution with reason', () => {
    const e = toRunEvent(
      raw({ event_type: 'approval_received', data: { decision: 'rejected', reason: 'fix tests' } })
    );
    if (e.kind !== 'approval') throw new Error('unreachable');
    expect(e.resolution).toEqual({
      kind: 'rejected',
      at: '2026-06-05T10:00:00Z',
      reason: 'fix tests',
    });
  });

  test('approval_received with a missing/unknown decision stays unresolved (never silently approved)', () => {
    const missing = toRunEvent(raw({ event_type: 'approval_received', data: {} }));
    if (missing.kind !== 'approval') throw new Error('unreachable');
    expect(missing.resolution).toBeNull();

    const garbage = toRunEvent(raw({ event_type: 'approval_received', data: { decision: '???' } }));
    if (garbage.kind !== 'approval') throw new Error('unreachable');
    expect(garbage.resolution).toBeNull();
  });
});

describe('toRunEvent — deprecation notice (#2781)', () => {
  test('workflow_deprecation_notice renders data.notice as text', () => {
    const e = toRunEvent(
      raw({
        event_type: 'workflow_deprecation_notice',
        data: {
          workflowName: 'archon-fix',
          notice: 'This workflow is deprecated. Switch to the sdlc pack instead.',
        },
      })
    );
    expect(e.kind).toBe('text');
    if (e.kind !== 'text') throw new Error('unreachable');
    expect(e.content).toBe('This workflow is deprecated. Switch to the sdlc pack instead.');
  });

  test('a notice-less payload falls back to a generic line, never raw JSON', () => {
    const e = toRunEvent(
      raw({ event_type: 'workflow_deprecation_notice', data: { workflowName: 'archon-fix' } })
    );
    expect(e.kind).toBe('text');
    if (e.kind !== 'text') throw new Error('unreachable');
    expect(e.content).toContain('deprecated');
    expect(e.content).not.toContain('archon-fix');
  });
});

describe('toRunEvent — inconclusive credential check (#5185)', () => {
  test('renders the provider, vendor and evidence as visible text', () => {
    const e = toRunEvent(
      raw({
        event_type: 'credential_check_inconclusive',
        data: {
          provider: 'codex',
          vendor: 'openai',
          source: 'native',
          evidence: 'workspace routing discovery failed',
        },
      })
    );
    expect(e.kind).toBe('text');
    if (e.kind !== 'text') throw new Error('unreachable');
    for (const part of ['codex', 'openai', 'workspace routing discovery failed']) {
      expect(e.content).toContain(part);
    }
  });
});

describe('toRunEvent — run_credential_sources (#7822)', () => {
  test('names the credential each provider spends and where its choice comes from', () => {
    const e = toRunEvent(
      raw({
        event_type: 'run_credential_sources',
        data: {
          credentials: [
            {
              provider: 'claude',
              vendor: 'anthropic',
              source: 'archon',
              name: 'work',
              scope: 'install',
            },
            { provider: 'pi', vendor: 'groq', source: 'archon', name: 'team', scope: 'project' },
            { provider: 'codex', vendor: 'openai', source: 'native' },
          ],
        },
      })
    );
    expect(e.kind).toBe('text');
    if (e.kind !== 'text') throw new Error('unreachable');
    expect(e.content).toBe(
      "Credentials: claude (anthropic) spends 'work' (install default); pi (groq) spends 'team' (project default); codex (openai) uses this host's login"
    );
  });
});

describe('toRunEvent — provider slot wait (#2817)', () => {
  test('reads a slot wait as its state, provider and cap, and words it for the log', () => {
    const slot = { nodeId: 'review', provider: 'codex', attemptId: 'a1', capacity: 2 };
    const read = (state: string): RunEvent =>
      toRunEvent(
        raw({ event_type: 'provider_slot_wait', step_name: 'review', data: { ...slot, state } })
      );
    const waiting = read('waiting');
    expect(waiting).toMatchObject({ kind: 'slot_wait', state: 'waiting', provider: 'codex' });
    if (waiting.kind !== 'slot_wait') throw new Error('unreachable');
    expect(slotWaitText(waiting)).toBe('Waiting for a codex slot (cap 2)');
    const admitted = read('admitted');
    if (admitted.kind !== 'slot_wait') throw new Error('unreachable');
    expect(slotWaitText(admitted)).toBe('Took a codex slot');
    // A state this console does not know stays visible as it was written.
    expect(read('released').kind).toBe('system');
  });

  test('an operator message is visible text: what the engine says of it, then its text', () => {
    const event = toRunEvent({
      ...raw({
        event_type: 'operator_message',
        step_name: 'review',
        data: { state: 'delivered', text: 'Skip the slow suite.' },
      }),
      operator_message: '[review] message from alice, handed to the agent',
    });
    expect(event).toMatchObject({
      kind: 'text',
      nodeId: 'review',
      content: '[review] message from alice, handed to the agent:\nSkip the slow suite.',
    });
  });
});

describe('toRunEvent — workflow lifecycle', () => {
  test('workflow_failed surfaces the error in `detail`', () => {
    const e = toRunEvent(raw({ event_type: 'workflow_failed', data: { error: 'node X failed' } }));
    if (e.kind !== 'system') throw new Error('unreachable');
    expect(e.label).toBe('Workflow failed');
    expect(e.detail).toBe('node X failed');
  });
});

describe('toRunEvent — fallback', () => {
  test.each(['mystery_event', 'node_suspended'])(
    'structured %s records are system events rather than agent questions',
    event_type => {
      const e = toRunEvent(raw({ event_type, data: { foo: 'bar' } }));
      expect(e).toMatchObject({ kind: 'system', label: event_type, detail: '{"foo":"bar"}' });
    }
  );
  test.each(['text', 'message'])('a prose-bearing event keeps its %s content', field => {
    const e = toRunEvent(
      raw({ event_type: 'agent_text', data: { [field]: 'Which target should I use?' } })
    );
    expect(e).toMatchObject({ kind: 'text', content: 'Which target should I use?' });
  });

  test.each(['started', 'completed', 'failed'])(
    'worktree setup %s shows its message without creating node transitions',
    phase => {
      const message =
        phase === 'failed'
          ? 'Worktree setup 1 failed with exit code 7'
          : `Worktree setup 1 ${phase}: ./setup.sh`;
      const event = toRunEvent(
        raw({
          event_type: `worktree_setup_${phase}`,
          step_name: null,
          data: { attemptId: 'setup-attempt', message, stderrTail: 'evidence' },
        })
      );
      expect(event).toMatchObject({ kind: 'text', nodeId: null, content: message });
      expect(foldNodeRuns([event], [])).toEqual([]);
    }
  );
});

describe('countTerminalNodes', () => {
  test('pending and running nodes are excluded from the total', () => {
    expect(
      countTerminalNodes([
        { node_id: 'a', state: 'pending' },
        { node_id: 'b', state: 'running' },
      ])
    ).toEqual({ completed: 0, total: 0 });
  });

  test('completed counts toward completed+total; failed/skipped only toward total', () => {
    expect(
      countTerminalNodes([
        { node_id: 'a', state: 'completed' },
        { node_id: 'b', state: 'failed' },
        { node_id: 'c', state: 'skipped' },
      ])
    ).toEqual({ completed: 1, total: 3 });
  });
});

describe('foldNodeRuns', () => {
  const at = (s: string): string => `2026-06-05T10:0${s}:00Z`;
  const node = (
    nodeId: string | null,
    eventType: string,
    over: { created_at?: string; data?: Record<string, unknown> } = {}
  ) => toRunEvent(raw({ event_type: eventType, step_name: nodeId, ...over }));
  const state = (node_id: string, nodeState: RunNodeState['state']): RunNodeState => ({
    node_id,
    state: nodeState,
  });

  test('no events → no runs', () => {
    expect(foldNodeRuns([], [state('plan', 'pending')])).toEqual([]);
  });

  test('a running node waiting for a provider slot names it, until it takes one or starts again', () => {
    const wait = (stateName: string, minute: string) =>
      node('review', 'provider_slot_wait', {
        created_at: at(minute),
        data: {
          state: stateName,
          nodeId: 'review',
          provider: 'codex',
          attemptId: 'a',
          capacity: 1,
        },
      });
    const started = node('review', 'node_started', { created_at: at('0') });
    const slotWait = (events: RunEvent[], nodeState: RunNodeState['state'] = 'running') =>
      foldNodeRuns(events, [state('review', nodeState)])[0]?.slotWait;
    expect(slotWait([started])).toBeNull();
    expect(slotWait([started, wait('waiting', '1')])).toBe('codex');
    expect(slotWait([started, wait('waiting', '1'), wait('admitted', '2')])).toBeNull();
    // A retry starts the node again; the earlier attempt's wait does not carry over.
    const retried = [
      started,
      wait('waiting', '1'),
      node('review', 'node_failed', { created_at: at('2'), data: { error: 'x' } }),
      node('review', 'node_started', { created_at: at('3') }),
    ];
    expect(slotWait(retried)).toBeNull();
    // Only a running node is waiting; an ended one keeps its own state.
    expect(slotWait([started, wait('waiting', '1')], 'failed')).toBeNull();
  });

  test('a failed node carries its error; a node that failed and then completed does not', () => {
    const events = [
      node('boom', 'node_started', { created_at: at('0') }),
      node('boom', 'node_failed', {
        created_at: at('1'),
        data: { error: 'exit 1: no key', failure_kind: 'schema_unmet' },
      }),
    ];
    expect(foldNodeRuns(events, [state('boom', 'failed')])[0]).toMatchObject({
      error: 'exit 1: no key',
      failureKind: 'schema_unmet',
    });
    const retried = [
      ...events,
      node('boom', 'node_completed', {
        created_at: at('2'),
        data: { type: 'bash', node_output: 'ok' },
      }),
    ];
    expect(foldNodeRuns(retried, [state('boom', 'completed')])[0]).toMatchObject({
      error: null,
      failureKind: null,
      output: { text: 'ok' },
    });
  });

  test('a running node has no duration or end', () => {
    const runs = foldNodeRuns([node('plan', 'node_started')], [state('plan', 'running')]);
    expect(runs).toHaveLength(1);
    expect(runs[0]).toMatchObject({
      nodeId: 'plan',
      status: 'running',
      endedAt: null,
      durationMs: null,
    });
  });

  test('started + completed renders ONE completed run carrying duration + cost/turns/stop', () => {
    const runs = foldNodeRuns(
      [
        node('plan', 'node_started', { created_at: at('0') }),
        node('plan', 'node_completed', {
          created_at: at('5'),
          data: { duration_ms: 11370, cost_usd: 0.1399, num_turns: 3, stop_reason: 'end_turn' },
        }),
      ],
      [state('plan', 'completed')]
    );
    expect(runs).toHaveLength(1);
    expect(runs[0]).toMatchObject({
      nodeId: 'plan',
      status: 'completed',
      startedAt: at('0'),
      endedAt: at('5'),
      durationMs: 11370,
      costUsd: 0.1399,
      numTurns: 3,
      stopReason: 'end_turn',
    });
  });

  // The engine's state wins over anything the transitions suggest: these are the
  // histories a client-side "ever completed wins" fold got wrong after a resume.
  test('a completed node reset on resume whose re-run failed shows failed', () => {
    const runs = foldNodeRuns(
      [
        node('prepare', 'node_completed', {
          created_at: at('1'),
          data: { duration_ms: 900, cost_usd: 0.05 },
        }),
        node('prepare', 'node_always_run_reset', { created_at: at('4') }),
        node('prepare', 'node_started', { created_at: at('5') }),
        node('prepare', 'node_failed', { created_at: at('8'), data: { duration_ms: 10 } }),
      ],
      [state('prepare', 'failed')]
    );
    expect(runs).toHaveLength(1);
    expect(runs[0]).toMatchObject({
      status: 'failed',
      startedAt: at('1'),
      endedAt: at('8'),
      durationMs: 10,
      // The earlier completion's spend belongs to an attempt the state no longer reflects.
      costUsd: null,
      numTurns: null,
      stopReason: null,
    });
  });

  test('a completed node reset to pending shows no end and no earlier cost', () => {
    const runs = foldNodeRuns(
      [
        node('prepare', 'node_completed', {
          created_at: at('1'),
          data: { duration_ms: 900, cost_usd: 0.12, num_turns: 4, stop_reason: 'end_turn' },
        }),
        node('prepare', 'node_always_run_reset', { created_at: at('4') }),
      ],
      [state('prepare', 'pending')]
    );
    expect(runs[0]).toMatchObject({
      status: 'pending',
      endedAt: null,
      durationMs: null,
      costUsd: null,
      numTurns: null,
      stopReason: null,
    });
  });

  test('a node replayed from a prior success keeps the completion it replays', () => {
    const runs = foldNodeRuns(
      [
        node('plan', 'node_started', { created_at: at('0') }),
        node('plan', 'node_completed', {
          created_at: at('3'),
          data: { duration_ms: 3000, cost_usd: 0.12, num_turns: 2 },
        }),
        node('plan', 'node_skipped_prior_success', {
          created_at: at('7'),
          data: { reason: 'prior_success' },
        }),
      ],
      [state('plan', 'completed')]
    );
    expect(runs[0]).toMatchObject({
      status: 'completed',
      endedAt: at('3'),
      durationMs: 3000,
      costUsd: 0.12,
      numTurns: 2,
      skipReason: null,
    });
  });

  test('a node completed only by a prior-success replay ends at the replay', () => {
    const runs = foldNodeRuns(
      [
        node('plan', 'node_skipped_prior_success', {
          created_at: at('7'),
          data: { reason: 'prior_success' },
        }),
      ],
      [state('plan', 'completed')]
    );
    expect(runs[0]).toMatchObject({
      status: 'completed',
      endedAt: at('7'),
      durationMs: null,
      costUsd: null,
      skipReason: null,
    });
  });

  test('a skipped node carries reason + expr and skipped status', () => {
    const runs = foldNodeRuns(
      [
        node('web-research', 'node_skipped', {
          data: { reason: 'when_condition', expr: "$classify.output.type != 'bug'" },
        }),
      ],
      [state('web-research', 'skipped')]
    );
    expect(runs[0]).toMatchObject({
      nodeId: 'web-research',
      status: 'skipped',
      skipReason: 'when_condition',
      skipExpr: "$classify.output.type != 'bug'",
    });
  });

  test('a retried node that completed takes duration/cost from the completion', () => {
    const runs = foldNodeRuns(
      [
        node('build', 'node_started', { created_at: at('0') }),
        node('build', 'node_failed', { created_at: at('2'), data: { duration_ms: 42 } }),
        node('build', 'node_completed', {
          created_at: at('8'),
          data: { duration_ms: 900, cost_usd: 0.05, num_turns: 2 },
        }),
      ],
      [state('build', 'completed')]
    );
    expect(runs).toHaveLength(1);
    expect(runs[0]).toMatchObject({
      status: 'completed',
      durationMs: 900,
      costUsd: 0.05,
      numTurns: 2,
    });
  });

  test('multiple nodes are returned sorted by startedAt', () => {
    const runs = foldNodeRuns(
      [
        node('second', 'node_started', { created_at: at('5') }),
        node('first', 'node_started', { created_at: at('1') }),
      ],
      [state('second', 'running'), state('first', 'running')]
    );
    expect(runs.map(r => r.nodeId)).toEqual(['first', 'second']);
  });

  test('transitions for a node the engine does not list are not rendered', () => {
    expect(
      foldNodeRuns([node(null, 'node_completed'), node('ghost', 'node_completed')], [])
    ).toEqual([]);
  });
});

describe('foldNodeRuns — what a step ran on and did not report', () => {
  const row = (event_type: string, data: Record<string, unknown>) =>
    toRunEvent(raw({ event_type, step_name: 'plan', data }));
  const run = (events: RunEvent[], state: RunNodeState['state']) =>
    foldNodeRuns(events, [{ node_id: 'plan', state }])[0];

  test("the binding is that of the attempt behind the node's state", () => {
    const sonnet = { provider: 'claude', model: 'sonnet', tier: 'medium', effort: 'high' };
    const codex = { provider: 'codex', model: 'gpt-6' };
    const first = [
      row('node_started', sonnet),
      row('node_completed', { ...sonnet, model_usage: { resolved: 'claude-haiku-5-5' } }),
    ];
    expect(run(first, 'completed')?.binding).toEqual({
      ...sonnet,
      resolvedModel: 'claude-haiku-5-5',
    });
    expect(run(first, 'pending')?.binding).toBeNull();

    const retried = [...first, row('node_started', codex)];
    expect(run(retried, 'running')?.binding).toMatchObject(codex);
    const failed = [...retried, row('node_failed', { ...codex, error: 'x' })];
    expect(run(failed, 'failed')?.binding).toMatchObject(codex);
  });

  const missing = (reason: string) => {
    const measurement = { source: 'unavailable', reason };
    return {
      provider: 'codex',
      binding: { model: { resolved: measurement } },
      spend: { costUsd: measurement, numTurns: measurement, tokens: measurement },
    };
  };
  const figures = (resolvedModel: string | null) => ({
    binding: { resolvedModel },
    costUsd: resolvedModel,
    numTurns: resolvedModel,
    tokens: resolvedModel,
  });

  test.each([
    ['a figure the provider gave none for', missing('unsupported'), 'not_reported'],
    ['a figure that does not apply', missing('not_applicable'), null],
    ['an old row without measurements', { provider: 'codex' }, null],
  ] as const)('a completed step with %s', (_name, data, expected) => {
    expect(run([row('node_completed', data)], 'completed')).toMatchObject(figures(expected));
  });

  test('a running step does not say a figure is missing, though its start records none', () => {
    expect(run([row('node_started', missing('unsupported'))], 'running')).toMatchObject(
      figures(null)
    );
  });
});

describe('foldNodeRuns — cost scope', () => {
  const completed = (stepName: string, costUsd: number, scope: CostScope) =>
    toRunEvent(
      raw({
        event_type: 'node_completed',
        step_name: stepName,
        data: { cost_usd: costUsd },
        cost_scope: scope,
      })
    );
  // Each row is its node's only completion, so the engine reports every node completed.
  const foldCompleted = (events: RunEvent[]) =>
    foldNodeRuns(
      events,
      events.map(e => ({ node_id: e.nodeId ?? '', state: 'completed' as const }))
    );

  test.each([
    { cost_partial: true },
    { spend: { costUsd: { source: 'provider', value: 0.03, partial: true } } },
  ])('partial proof follows the latest completion and engine state (%j)', proof => {
    const partial = toRunEvent(
      raw({ event_type: 'node_completed', data: { cost_usd: 0.03, ...proof } })
    );
    const replay = toRunEvent(raw({ event_type: 'node_skipped_prior_success' }));
    for (const state of ['pending', 'running', 'completed', 'failed', 'skipped'] as const) {
      const [run] = foldNodeRuns([partial, replay], [{ node_id: 'node-a', state }]);
      expect(run?.costPartial).toBe(state === 'completed');
    }
    const exact = completed('node-a', 0, 'own');
    expect(foldCompleted([partial, exact])[0]).toMatchObject({ costUsd: 0, costPartial: false });
  });

  test('a composed fan-out: only own-scope costs count, and they sum to the run total', () => {
    // A two-item compose_fan_out at $0.02 per call (#3657): the server serves the leaves
    // as own spend, the instance terminals and the wrapper as totals restating them.
    const runTotal = 0.04;
    const runs = foldCompleted([
      completed('fan__0__leaf', 0.02, 'own'),
      completed('fan__1__leaf', 0.02, 'own'),
      completed('fan__0', 0.02, 'total'),
      completed('fan__1', 0.02, 'total'),
      completed('fan', 0.04, 'total'),
    ]);
    const scopeOf = Object.fromEntries(runs.map(r => [r.nodeId, r.costScope]));
    expect(scopeOf).toEqual({
      fan__0__leaf: 'own',
      fan__1__leaf: 'own',
      fan__0: 'total',
      fan__1: 'total',
      fan: 'total',
    });
    const ownSum = runs
      .filter(r => r.costScope === 'own')
      .reduce((sum, r) => sum + Number(r.costUsd), 0);
    expect(ownSum).toBeCloseTo(runTotal, 10);
  });

  test('the scope is only what the server serves, never read from the row data', () => {
    const [run] = foldCompleted([
      toRunEvent(
        raw({
          event_type: 'node_completed',
          step_name: 'build',
          data: { cost_usd: 0.05, accounting: 'amendment', aggregate: true },
        })
      ),
    ]);
    expect(run).toMatchObject({ costUsd: 0.05, costScope: null });
  });
});

describe('toRunEvent — container lifecycle (DB rows)', () => {
  test('container_created → system event with the container id', () => {
    const e = toRunEvent(
      raw({
        event_type: 'container_created',
        step_name: 'container',
        data: { containerId: 'cabbc1f406f6abcdef' },
      })
    );
    expect(e.kind).toBe('system');
    if (e.kind === 'system') {
      expect(e.label).toBe('Container created');
      expect(e.detail).toBe('cabbc1f406f6'); // 12-char short id
    }
  });
});

test.each([
  { row: {}, label: 'Attention notice sent' },
  { row: { baseline: true }, label: 'Attention baseline recorded' },
  { row: { baseline: true, delivered: true }, label: 'Attention notice sent' },
])('attention audit rows stay out of agent text ($row: $label)', ({ row, label }) => {
  expect(
    toRunEvent(
      raw({
        event_type: 'attention_notice_sent',
        data: {
          destination: 'web-push',
          key: 'review:pause-1',
          ...row,
        },
      })
    )
  ).toMatchObject({
    kind: 'system',
    label,
    detail: 'web-push',
  });
});

test('an undelivered pause notice is a system row, not a failure', () => {
  expect(
    toRunEvent(
      raw({
        event_type: 'pause_notice_undelivered',
        step_name: 'review',
        data: { nodeId: 'review', platform: 'slack' },
      })
    )
  ).toMatchObject({
    kind: 'system',
    label: 'Pause notice not delivered; the run is still waiting',
    detail: 'slack',
  });
});

describe('cleanup warning payload validation', () => {
  test.each([{}, { warnings: 'lost' }, { warnings: [] }, { warnings: ['valid', 123] }])(
    'reports malformed cleanup warning data %j',
    data => {
      expect(toRunEvent(raw({ event_type: 'workflow_cleanup_warning', data }))).toMatchObject({
        kind: 'text',
        content: expect.stringContaining('Invalid workflow_cleanup_warning payload'),
      });
    }
  );
});
