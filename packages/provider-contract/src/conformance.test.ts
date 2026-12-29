import { readFile } from 'fs/promises';
import { join } from 'path';
import { describe, expect, test } from 'bun:test';
import {
  checkCredentialStatuses,
  checkBackgroundSettle,
  checkEventVocabulary,
  checkFailureClasses,
  checkMcpConfigEnv,
  checkSessionIdReported,
  checkSettled,
  runProviderConformance,
  type CredentialStatusCase,
  type ProviderFailureCase,
  type ProviderForkCase,
  type ProviderMcpEnvCase,
  type ProviderTurnCase,
} from './conformance';
import { credentialStatusSchema } from './credential-status';
import { expandMcpConfigEnv, parseMcpConfigText, resolveMcpEnvSource } from './mcp-config';

function turn(...chunks: unknown[]): () => AsyncIterable<unknown> {
  return async function* () {
    yield* chunks;
  };
}

const resumable = { sessionResume: true, backgroundWork: 'unobserved' as const };

const failedTurnEnd = [
  { type: 'result', isError: true, failure: { class: 'auth', evidence: 'HTTP 401' } },
  { type: 'settled' },
];

const conforming: ProviderFailureCase = {
  name: 'expired key',
  expected: 'auth',
  evidence: 'HTTP 401',
  run: turn({ type: 'agent_message_chunk', text: 'partial' }, ...failedTurnEnd),
};

const settlingTurn: ProviderTurnCase = {
  name: 'background work',
  run: turn(
    { type: 'session', sessionId: 'session-1' },
    { type: 'result', sessionId: 'session-1' },
    { type: 'state_update', state: 'running' },
    { type: 'result', sessionId: 'session-1' },
    { type: 'settled' }
  ),
};

describe('failure-class conformance', () => {
  test('a provider that reports the expected class conforms', async () => {
    expect(
      await runProviderConformance({
        capabilities: resumable,
        failureCases: [conforming],
        turns: [settlingTurn],
      })
    ).toEqual([]);
  });

  test.each<[string, ProviderFailureCase, string]>([
    [
      'wrong class',
      {
        ...conforming,
        run: turn({
          type: 'result',
          isError: true,
          failure: { class: 'transient', evidence: 'HTTP 401' },
        }),
      },
      'expired key: reported transient, expected auth',
    ],
    [
      'evidence that drops the vendor text',
      {
        ...conforming,
        run: turn({
          type: 'result',
          isError: true,
          failure: { class: 'auth', evidence: 'authentication failed' },
        }),
      },
      'expired key: evidence does not keep the vendor text "HTTP 401"',
    ],
    [
      'a failed result without isError',
      {
        ...conforming,
        run: turn({ type: 'result', failure: { class: 'auth', evidence: 'HTTP 401' } }),
      },
      'expired key: a failed result does not set isError',
    ],
    [
      'no failure on the result',
      { ...conforming, run: turn({ type: 'result', isError: true, errors: ['401'] }) },
      'expired key: result carries no failure',
    ],
    [
      'malformed failure',
      { ...conforming, run: turn({ type: 'result', failure: { class: 'auth', evidence: '' } }) },
      'expired key: failure is malformed',
    ],
    [
      'no result',
      { ...conforming, run: turn({ type: 'assistant', content: 'x' }) },
      'expired key: expected one result, got 0',
    ],
    [
      'two results',
      {
        ...conforming,
        run: turn(
          { type: 'result', failure: { class: 'auth', evidence: 'a' } },
          { type: 'result', failure: { class: 'auth', evidence: 'b' } }
        ),
      },
      'expired key: expected one result, got 2',
    ],
    [
      'throws instead of reporting',
      {
        ...conforming,
        run: () => ({
          [Symbol.asyncIterator]: () => ({
            next: () => Promise.reject(new Error('Claude Code auth error: 401')),
          }),
        }),
      },
      'expired key: threw instead of reporting a typed failure',
    ],
  ])('flags %s', async (_label, failureCase, violation) => {
    const violations = await checkFailureClasses([failureCase]);
    expect(violations).toHaveLength(1);
    expect(violations[0]).toStartWith(violation);
  });
});

describe('settled conformance', () => {
  test.each([
    { type: 'state_update', state: 'running' },
    { type: 'tool_call', toolCallId: 'wake', name: 'bash' },
    { type: 'subtask', taskId: 'wake', status: 'started' },
  ])('requires a fresh result after %j', async wake => {
    const stale = { name: 'wake', run: turn({ type: 'result' }, wake, { type: 'settled' }) };
    expect(await checkSettled([stale])).toEqual([
      'wake: settled arrives before the current phase result',
    ]);
    expect(
      await checkSettled([
        {
          name: 'wake',
          run: turn({ type: 'result' }, wake, { type: 'result' }, { type: 'settled' }),
        },
      ])
    ).toEqual([]);
  });

  test('a heartbeat preserves the current result', async () => {
    expect(
      await checkSettled([
        {
          name: 'heartbeat',
          run: turn({ type: 'result' }, { type: 'heartbeat' }, { type: 'settled' }),
        },
      ])
    ).toEqual([]);
  });

  test.each<[string, ProviderTurnCase, string]>([
    [
      'no settled',
      { ...settlingTurn, run: turn({ type: 'result', sessionId: 'session-1' }) },
      'background work: expected one settled, got 0',
    ],
    [
      'two settled',
      {
        ...settlingTurn,
        run: turn(
          { type: 'result', sessionId: 'session-1' },
          { type: 'settled' },
          { type: 'settled' }
        ),
      },
      'background work: expected one settled, got 2',
    ],
    [
      'settled before the final result',
      {
        ...settlingTurn,
        run: turn(
          { type: 'result', sessionId: 'session-1' },
          { type: 'settled' },
          { type: 'result', sessionId: 'session-1' }
        ),
      },
      'background work: settled is not the last chunk',
    ],
    [
      'settled with no result',
      { ...settlingTurn, run: turn({ type: 'settled' }) },
      'background work: settled arrives before the current phase result',
    ],
  ])('flags %s', async (_label, turnCase, violation) => {
    const violations = await checkSettled([turnCase]);
    expect(violations).toHaveLength(1);
    expect(violations[0]).toStartWith(violation);
  });

  test('a failed turn must settle too', async () => {
    const unsettledFailure: ProviderFailureCase = {
      ...conforming,
      run: turn({
        type: 'result',
        isError: true,
        failure: { class: 'auth', evidence: 'HTTP 401' },
      }),
    };
    expect(
      await runProviderConformance({
        capabilities: resumable,
        failureCases: [unsettledFailure],
        turns: [settlingTurn],
      })
    ).toEqual(['expired key: expected one settled, got 0']);
  });
});

const toolTurnChunks: Record<string, unknown>[] = [
  { type: 'tool_call', toolCallId: 'a', name: 'Read' },
  { type: 'tool_call', toolCallId: 'b', name: 'Bash', title: 'sleep 60' },
  { type: 'subtask', taskId: 't', status: 'started' },
  { type: 'tool_call_update', toolCallId: 'a', status: 'completed', output: 'file' },
  { type: 'subtask', taskId: 't', status: 'completed' },
  { type: 'tool_call_update', toolCallId: 'b', status: 'cancelled' },
  { type: 'result', sessionId: 'session-1', stopReason: 'cancelled' },
  { type: 'settled' },
];

const toolTurn: ProviderTurnCase = { name: 'tool turn', run: turn(...toolTurnChunks) };

describe('event vocabulary conformance', () => {
  test('a conforming tool turn passes every check', async () => {
    expect(
      await runProviderConformance({
        capabilities: resumable,
        failureCases: [conforming],
        turns: [settlingTurn],
        toolTurn,
      })
    ).toEqual([]);
  });

  test.each<[string, unknown[], string]>([
    [
      'an unparseable chunk',
      [
        { type: 'assistant', content: 'hi' },
        { type: 'result', sessionId: 'session-1' },
        { type: 'settled' },
      ],
      'tool turn: rule 1, chunk 0 (type "assistant") is not a provider chunk',
    ],
    [
      'an unclosed tool call',
      [
        { type: 'tool_call', toolCallId: 'a', name: 'Read' },
        { type: 'result', sessionId: 'session-1' },
        { type: 'settled' },
      ],
      'tool turn: rule 2, tool call a is still open at a result',
    ],
    [
      'a tool call left open at the end of the stream',
      [{ type: 'tool_call', toolCallId: 'a', name: 'Read' }],
      'tool turn: rule 2, tool call a is never closed',
    ],
    [
      'a tool call closed only after the result',
      [
        { type: 'tool_call', toolCallId: 'a', name: 'Read' },
        { type: 'result', sessionId: 'session-1' },
        { type: 'tool_call_update', toolCallId: 'a', status: 'completed' },
        { type: 'settled' },
      ],
      'tool turn: rule 2, tool call a is still open at a result',
    ],
    [
      'a call started after the first result and left open at the next',
      [
        { type: 'result', sessionId: 'session-1' },
        { type: 'tool_call', toolCallId: 'a', name: 'Read' },
        { type: 'result', sessionId: 'session-1' },
        { type: 'settled' },
      ],
      'tool turn: rule 2, tool call a is still open at a result',
    ],
    [
      'a tool call closed twice',
      [
        { type: 'tool_call', toolCallId: 'a', name: 'Read' },
        { type: 'tool_call_update', toolCallId: 'a', status: 'completed' },
        { type: 'tool_call_update', toolCallId: 'a', status: 'failed' },
        { type: 'result', sessionId: 'session-1' },
        { type: 'settled' },
      ],
      'tool turn: rule 2, tool call a is closed twice',
    ],
    [
      'a duplicate tool call id',
      [
        { type: 'tool_call', toolCallId: 'a', name: 'Read' },
        { type: 'tool_call_update', toolCallId: 'a', status: 'completed' },
        { type: 'tool_call', toolCallId: 'a', name: 'Read' },
        { type: 'result', sessionId: 'session-1' },
        { type: 'settled' },
      ],
      'tool turn: rule 2, tool call a is started twice',
    ],
    [
      'an update without a start',
      [
        { type: 'tool_call_update', toolCallId: 'z', status: 'completed' },
        { type: 'result', sessionId: 'session-1' },
        { type: 'settled' },
      ],
      'tool turn: rule 3, tool call z is updated before it starts',
    ],
    [
      'a subtask left open at settled',
      [
        { type: 'subtask', taskId: 't', status: 'started' },
        { type: 'subtask', taskId: 't', status: 'running' },
        { type: 'result', sessionId: 'session-1' },
        { type: 'settled' },
      ],
      'tool turn: rule 4, subtask t is still open at settled',
    ],
    [
      'a subtask seen only as running',
      [
        { type: 'subtask', taskId: 't', status: 'running' },
        { type: 'result', sessionId: 'session-1' },
        { type: 'settled' },
      ],
      'tool turn: rule 4, subtask t is still open at settled',
    ],
    [
      'a session announced twice',
      [
        { type: 'session', sessionId: 'session-1' },
        { type: 'session', sessionId: 'session-1' },
        { type: 'result', sessionId: 'session-1' },
        { type: 'settled' },
      ],
      'tool turn: rule 5, session is announced twice',
    ],
    [
      'a session announced after a result',
      [
        { type: 'result', sessionId: 'session-1' },
        { type: 'session', sessionId: 'session-1' },
        { type: 'settled' },
      ],
      'tool turn: rule 5, session is announced after a result',
    ],
    [
      'a result that names another session than the announced one',
      [
        { type: 'session', sessionId: 'session-1' },
        { type: 'result', sessionId: 'session-2' },
        { type: 'settled' },
      ],
      'tool turn: rule 5, a result names session session-2, not the announced session-1',
    ],
    [
      'a subtask that runs again after it completed',
      [
        { type: 'subtask', taskId: 't', status: 'started' },
        { type: 'subtask', taskId: 't', status: 'completed' },
        { type: 'subtask', taskId: 't', status: 'running' },
        { type: 'result', sessionId: 'session-1' },
        { type: 'settled' },
      ],
      'tool turn: rule 4, subtask t is still open at settled',
    ],
  ])('flags %s', async (_label, chunks, violation) => {
    expect(await checkEventVocabulary([{ name: 'tool turn', run: turn(...chunks) }])).toEqual([
      expect.stringContaining(violation),
    ]);
  });

  test.each(['failed', 'stopped'])('a subtask closes with %s', async status => {
    const closed = turn(
      { type: 'subtask', taskId: 't', status: 'started' },
      { type: 'subtask', taskId: 't', status },
      { type: 'result', sessionId: 'session-1' },
      { type: 'settled' }
    );
    expect(await checkEventVocabulary([{ name: 'tool turn', run: closed }])).toEqual([]);
  });

  test('a refused update closes a call the turn never started', async () => {
    const declined = turn(
      { type: 'result', sessionId: 'session-1' },
      { type: 'tool_call_update', toolCallId: 'z', status: 'failed', refused: true },
      { type: 'settled' }
    );
    expect(await checkEventVocabulary([{ name: 'tool turn', run: declined }])).toEqual([]);
  });

  test('a refusal-only call takes one update and no start afterwards', async () => {
    const repeated = turn(
      { type: 'tool_call_update', toolCallId: 'z', status: 'failed', refused: true },
      { type: 'tool_call_update', toolCallId: 'z', status: 'failed', refused: true },
      { type: 'result', sessionId: 'session-1' },
      { type: 'settled' }
    );
    expect(await checkEventVocabulary([{ name: 'tool turn', run: repeated }])).toEqual([
      expect.stringContaining('rule 2, tool call z is closed twice'),
    ]);
    const startedLater = turn(
      { type: 'tool_call_update', toolCallId: 'z', status: 'failed', refused: true },
      { type: 'tool_call', toolCallId: 'z', name: 'Bash' },
      { type: 'tool_call_update', toolCallId: 'z', status: 'completed' },
      { type: 'result', sessionId: 'session-1' },
      { type: 'settled' }
    );
    expect(await checkEventVocabulary([{ name: 'tool turn', run: startedLater }])).toEqual([
      expect.stringContaining('rule 2, tool call z is started after its refusal closed it'),
      expect.stringContaining('rule 2, tool call z is closed twice'),
    ]);
  });

  test('a call started after the first result may close before the next one', async () => {
    const backgroundCall = turn(
      { type: 'result', sessionId: 'session-1' },
      { type: 'tool_call', toolCallId: 'a', name: 'Read' },
      { type: 'tool_call_update', toolCallId: 'a', status: 'completed' },
      { type: 'result', sessionId: 'session-1' },
      { type: 'settled' }
    );
    expect(await checkEventVocabulary([{ name: 'tool turn', run: backgroundCall }])).toEqual([]);
  });

  test.each<[string, unknown[], string]>([
    [
      'an unclosed call',
      [
        { type: 'tool_call', toolCallId: 'a', name: 'Read' },
        { type: 'tool_call', toolCallId: 'b', name: 'Bash' },
        { type: 'tool_call_update', toolCallId: 'b', status: 'cancelled' },
        { type: 'result', sessionId: 'session-1' },
        { type: 'settled' },
      ],
      'tool turn: rule 2, tool call a is still open at a result',
    ],
    [
      'no interrupted call',
      [
        { type: 'tool_call', toolCallId: 'a', name: 'Read' },
        { type: 'tool_call_update', toolCallId: 'a', status: 'completed' },
        { type: 'tool_call', toolCallId: 'b', name: 'Read' },
        { type: 'tool_call_update', toolCallId: 'b', status: 'completed' },
        { type: 'result', sessionId: 'session-1' },
        { type: 'settled' },
      ],
      'tool turn: the tool turn needs two tool calls and one cancelled, got 2 and 0',
    ],
    [
      'only one call',
      [
        { type: 'tool_call', toolCallId: 'a', name: 'Read' },
        { type: 'tool_call_update', toolCallId: 'a', status: 'cancelled' },
        { type: 'result', sessionId: 'session-1' },
        { type: 'settled' },
      ],
      'tool turn: the tool turn needs two tool calls and one cancelled, got 1 and 1',
    ],
  ])('runProviderConformance flags a tool turn with %s', async (_label, chunks, violation) => {
    expect(
      await runProviderConformance({
        capabilities: resumable,
        failureCases: [conforming],
        turns: [settlingTurn],
        toolTurn: { name: 'tool turn', run: turn(...chunks) },
      })
    ).toEqual([violation]);
  });

  test('the tool turn must settle', async () => {
    const unsettled: ProviderTurnCase = {
      ...toolTurn,
      run: turn({ type: 'result', sessionId: 'session-1' }),
    };
    expect(
      await runProviderConformance({
        capabilities: resumable,
        failureCases: [conforming],
        turns: [],
        toolTurn: unsettled,
      })
    ).toContain('tool turn: expected one settled, got 0');
  });

  test('every fixture, not only the tool turn, must speak the vocabulary', async () => {
    const legacy = { type: 'assistant', content: 'hi' };
    const violations = await runProviderConformance({
      capabilities: resumable,
      failureCases: [{ ...conforming, run: turn(legacy, ...failedTurnEnd) }],
      turns: [
        {
          name: 'plain turn',
          run: turn(legacy, { type: 'result', sessionId: 'session-1' }, { type: 'settled' }),
        },
      ],
    });
    expect(violations).toEqual([
      expect.stringContaining('plain turn: rule 1, chunk 0 (type "assistant")'),
      expect.stringContaining('expired key: rule 1, chunk 0 (type "assistant")'),
    ]);
  });
});

describe('credential status conformance', () => {
  const secret = 'sk-planted-secret-value';
  const dead: CredentialStatusCase = {
    name: 'dead refresh token',
    expected: 'unusable',
    secret,
    check: async () => ({ state: 'unusable', source: 'archon', evidence: 'HTTP 401' }),
  };

  test('a status with the expected state and no secret conforms', async () => {
    expect(await checkCredentialStatuses([dead])).toEqual([]);
  });

  test.each<[string, CredentialStatusCase, string]>([
    [
      'the secret in evidence',
      {
        ...dead,
        check: async () => ({ state: 'unusable', source: 'archon', evidence: `bad key ${secret}` }),
      },
      'dead refresh token: status contains the credential value',
    ],
    [
      'the secret in a key the schema strips',
      {
        ...dead,
        check: async () => ({ state: 'unusable', source: 'archon', evidence: 'x', key: secret }),
      },
      'dead refresh token: status contains the credential value',
    ],
    [
      'the wrong state',
      { ...dead, check: async () => ({ state: 'usable', source: 'archon' }) },
      'dead refresh token: reported usable, expected unusable',
    ],
  ])('reports %s', async (_label, statusCase, violation) => {
    expect(await checkCredentialStatuses([statusCase])).toEqual([violation]);
  });

  test('reports a malformed status and a throw', async () => {
    const violations = await checkCredentialStatuses([
      { ...dead, check: async () => ({ state: 'unusable', source: 'archon' }) },
      {
        ...dead,
        check: async () => {
          throw new Error('boom');
        },
      },
    ]);
    expect(violations[0]).toStartWith('dead refresh token: status is malformed');
    expect(violations[1]).toBe('dead refresh token: threw instead of reporting a status (boom)');
  });
});

describe('credential status schema', () => {
  test.each(['unusable', 'check_failed'])('%s requires evidence', state => {
    expect(credentialStatusSchema.safeParse({ state, source: 'native' }).success).toBe(false);
    expect(
      credentialStatusSchema.safeParse({ state, source: 'native', evidence: 'why' }).success
    ).toBe(true);
  });

  test.each(['usable', 'not_connected', 'not_checked'])('%s needs no evidence', state => {
    expect(credentialStatusSchema.safeParse({ state, source: 'archon' }).success).toBe(true);
  });
});

describe('session id conformance', () => {
  test('a turn whose results all name their session conforms', async () => {
    expect(await checkSessionIdReported([settlingTurn])).toEqual([]);
  });

  test.each<[string, unknown]>([
    ['absent', undefined],
    ['empty', ''],
  ])('a result whose sessionId is %s is a violation', async (_label, sessionId) => {
    const unnamed: ProviderTurnCase = {
      name: 'plain turn',
      run: turn(
        { type: 'result', sessionId: 'session-1' },
        { type: 'result', sessionId },
        {
          type: 'settled',
        }
      ),
    };
    expect(
      await runProviderConformance({
        capabilities: resumable,
        failureCases: [conforming],
        turns: [unnamed],
      })
    ).toEqual(['plain turn: 1 of 2 results carry no sessionId']);
  });

  test('the tool turn must name its session too', async () => {
    const chunks = toolTurnChunks.map(chunk =>
      chunk.type === 'result' ? { ...chunk, sessionId: undefined } : chunk
    );
    expect(
      await runProviderConformance({
        capabilities: resumable,
        failureCases: [conforming],
        turns: [settlingTurn],
        toolTurn: { ...toolTurn, run: turn(...chunks) },
      })
    ).toEqual(['tool turn: 1 of 1 results carry no sessionId']);
  });

  test('a provider that cannot resume sessions is not asked to name one', async () => {
    const unnamed: ProviderTurnCase = {
      name: 'plain turn',
      run: turn({ type: 'result' }, { type: 'settled' }),
    };
    expect(
      await runProviderConformance({
        capabilities: { sessionResume: false, backgroundWork: 'unobserved' },
        failureCases: [conforming],
        turns: [unnamed],
      })
    ).toEqual([]);
  });
});

describe('runtime-backed background settlement', () => {
  test('checks a later live case after a conforming background case', async () => {
    let completed = false;
    expect(
      await checkBackgroundSettle([
        {
          name: 'completed first',
          runtimeStatus: () => (completed ? 'completed' : 'running'),
          run: async function* () {
            yield { type: 'subtask', taskId: 'first', status: 'started' };
            yield { type: 'result' };
            completed = true;
            yield { type: 'subtask', taskId: 'first', status: 'completed' };
            yield { type: 'settled' };
          },
        },
        {
          name: 'live second',
          runtimeStatus: () => 'running',
          run: turn(
            { type: 'subtask', taskId: 'second', status: 'started' },
            { type: 'result' },
            { type: 'settled' }
          ),
        },
      ])
    ).toEqual(['live second: runtime still reports second live at settled']);
  });

  test('reported providers must supply background evidence', async () => {
    expect(
      await runProviderConformance({
        capabilities: { sessionResume: false, backgroundWork: 'reported' },
        turns: [],
        failureCases: [],
      })
    ).toEqual(['reported provider has no background conformance cases']);
  });
  test('a background case that throws is a violation, not a rejected run', async () => {
    const violations = await runProviderConformance({
      capabilities: { sessionResume: false, backgroundWork: 'reported' },
      turns: [],
      failureCases: [],
      backgroundCases: [
        {
          name: 'throwing',
          runtimeStatus: () => 'running',
          run: async function* () {
            yield { type: 'subtask', taskId: 't', status: 'started' };
            throw new Error('stream broke');
          },
        },
      ],
    });
    expect(violations).toContain(
      'throwing: threw before its background work settled (stream broke)'
    );
  });
  test.each(['early settle', 'invented stop', 'runtime completion'] as const)('%s', async mode => {
    let status: 'running' | 'completed' = 'running';
    const violations = await checkBackgroundSettle([
      {
        name: mode,
        runtimeStatus: () => status,
        run: async function* () {
          yield { type: 'subtask', taskId: 't', status: 'started' };
          yield { type: 'result' };
          if (mode === 'runtime completion') {
            status = 'completed';
            yield { type: 'subtask', taskId: 't', status: 'completed' };
          } else if (mode === 'invented stop') {
            yield { type: 'subtask', taskId: 't', status: 'stopped' };
          }
          yield { type: 'settled' };
          status = 'completed';
        },
      },
    ]);
    if (mode === 'runtime completion') expect(violations).toEqual([]);
    else expect(violations).toContain(`${mode}: runtime still reports t live at settled`);
    if (mode === 'invented stop')
      expect(violations).toContain('invented stop: invented stopped for t');
  });
});

describe('session fork conformance', () => {
  const forking = { sessionResume: true, sessionFork: true, backgroundWork: 'unobserved' as const };
  const forkTurn: ProviderForkCase = {
    name: 'fork turn',
    source: 'session-1',
    run: turn({ type: 'result', sessionId: 'fork-1', resumed: true }, { type: 'settled' }),
  };

  test('a fork that restores the source into a new session conforms', async () => {
    expect(
      await runProviderConformance({
        capabilities: forking,
        failureCases: [conforming],
        turns: [settlingTurn],
        forkTurn,
      })
    ).toEqual([]);
  });

  test.each<[string, Record<string, unknown>, string]>([
    [
      'reuses the source session',
      { sessionId: 'session-1', resumed: true },
      'fork turn: a result names the source session, not a fork',
    ],
    [
      'does not report the source restored',
      { sessionId: 'fork-1' },
      'fork turn: a result does not report the source session restored',
    ],
  ])('a fork that %s is a violation', async (_label, result, violation) => {
    expect(
      await runProviderConformance({
        capabilities: forking,
        failureCases: [conforming],
        turns: [settlingTurn],
        forkTurn: { ...forkTurn, run: turn({ type: 'result', ...result }, { type: 'settled' }) },
      })
    ).toEqual([violation]);
  });

  test('a fork whose session chunk names the source is a violation', async () => {
    expect(
      await runProviderConformance({
        capabilities: forking,
        failureCases: [conforming],
        turns: [settlingTurn],
        forkTurn: {
          ...forkTurn,
          run: turn(
            { type: 'session', sessionId: 'session-1' },
            { type: 'result', sessionId: 'fork-1', resumed: true },
            { type: 'settled' }
          ),
        },
      })
    ).toEqual([
      'fork turn: rule 5, a result names session fork-1, not the announced session-1',
      'fork turn: the session chunk names the source session, not a fork',
    ]);
  });

  test('a provider that declares sessionFork must supply a fork turn', async () => {
    expect(
      await runProviderConformance({
        capabilities: forking,
        failureCases: [conforming],
        turns: [settlingTurn],
      })
    ).toEqual(['the provider declares sessionFork but the suite has no forkTurn']);
  });

  test('the fork turn must settle', async () => {
    expect(
      await runProviderConformance({
        capabilities: forking,
        failureCases: [conforming],
        turns: [],
        forkTurn: {
          ...forkTurn,
          run: turn({ type: 'result', sessionId: 'fork-1', resumed: true }),
        },
      })
    ).toEqual(['fork turn: expected one settled, got 0']);
  });
});

describe('MCP config env conformance', () => {
  test('resolveMcpEnvSource lets project vars override host env and isolates container runs', () => {
    const hostEnv = { SHARED: 'host', HOST_ONLY: 'from-host' };
    expect(resolveMcpEnvSource({ env: { SHARED: 'project', PROJ_ONLY: 'p' } }, hostEnv)).toEqual({
      SHARED: 'project',
      HOST_ONLY: 'from-host',
      PROJ_ONLY: 'p',
    });
    expect(
      resolveMcpEnvSource(
        {
          execContext: { kind: 'container', containerId: 'c1' },
          env: { PROJ_ONLY: 'p' },
        },
        hostEnv
      )
    ).toEqual({ PROJ_ONLY: 'p' });
  });

  function contractMcpCase(
    mode: 'conforming' | 'host-only' | 'leak-secret' | 'no-warning'
  ): ProviderMcpEnvCase {
    return {
      name: mode,
      run: async ({ mcpPath, cwd, env }) => {
        const parsed = parseMcpConfigText(await readFile(join(cwd, mcpPath), 'utf-8'), mcpPath);
        if (!parsed.ok) throw new Error(parsed.error);
        const envSource =
          mode === 'host-only' ? resolveMcpEnvSource(undefined) : resolveMcpEnvSource({ env });
        const { expanded, missingVars } = expandMcpConfigEnv(parsed.servers, envSource);
        const uniqueMissing = [...new Set(missingVars)];
        const chunks: unknown[] = [];
        if (mode !== 'no-warning' && uniqueMissing.length > 0) {
          chunks.push({
            type: 'warning',
            code: 'test.mcp_env_vars_missing',
            message: `MCP config references undefined env vars: ${uniqueMissing.join(', ')}`,
          });
        }
        if (mode === 'leak-secret') {
          chunks.push({
            type: 'agent_message_chunk',
            text: `leaked ${env.ARCHON_MCP_CONF_PROJECT_ONLY}`,
          });
        }
        return {
          servers: expanded as Record<
            string,
            { env?: Record<string, string>; headers?: Record<string, string> }
          >,
          chunks,
        };
      },
    };
  }

  test('a provider following resolveMcpEnvSource + expandMcpConfigEnv conforms', async () => {
    expect(await checkMcpConfigEnv(contractMcpCase('conforming'))).toEqual([]);
    expect(
      await runProviderConformance({
        capabilities: { ...resumable, sessionFork: false, mcp: true },
        failureCases: [conforming],
        turns: [settlingTurn],
        mcpEnvCase: contractMcpCase('conforming'),
      })
    ).toEqual([]);
  });

  test('a provider that expands only from process.env fails conformance', async () => {
    const violations = await checkMcpConfigEnv(contractMcpCase('host-only'));
    expect(violations).toContain(
      'host-only: project-only variable did not expand to its project value (got "")'
    );
    expect(violations).toContain(
      'host-only: project variable did not override Archon environment (got "host-shared-secret-value")'
    );
    expect(violations).toContain(
      'host-only: defined variable ARCHON_MCP_CONF_PROJECT_ONLY was warned as missing'
    );
  });

  test('a provider that omits missing-var warnings or leaks secret values fails conformance', async () => {
    const noWarn = await checkMcpConfigEnv(contractMcpCase('no-warning'));
    expect(noWarn.some(v => v.includes('ARCHON_MCP_CONF_MISSING did not emit a warning'))).toBe(
      true
    );
    const leaked = await checkMcpConfigEnv(contractMcpCase('leak-secret'));
    expect(leaked).toContain('leak-secret: streamed output contains an expanded secret value');
  });
});
