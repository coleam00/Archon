// @archon-test-isolated
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { trackTempRoots } from '@archon/paths/test-utils';
import type { MessageChunk } from '@archon/provider-contract';
import { executeDagWorkflow } from '../dag-executor';
import type { RunChildWorkflowFn } from './child-run';
import { rootLogger, setLogSink } from '@archon/paths/logger';
import { getWorkflowEventEmitter } from '../event-emitter';
import {
  createMockDeps,
  createMockPlatform,
  createMockStore,
  dagOptions,
  deliveredMessages,
  makeWorkflowRun,
  minimalConfig,
  mockLogFn,
  mockSendQueryDag,
  persistedEvents,
  type TestWorkflowDefinition,
} from './test-utils';

const SECRET = 'synthetic-failure-secret-4353';
const track = trackTempRoots();

beforeEach(() => {
  mockSendQueryDag.mockClear();
  // Through the real line writer, which is where a log line is masked.
  mockLogFn.mockImplementation((data, message) => {
    rootLogger.error(data as object, message);
  });
});

afterEach(() => {
  setLogSink(undefined);
});

/** Run `nodes` with the secret as a project variable, and gather every text of its failure. */
async function runFailing(
  workflow: Omit<TestWorkflowDefinition, 'name'>,
  envVars: Record<string, string> = { PROJECT_VALUE: SECRET },
  options: { block?: string; runChildWorkflow?: RunChildWorkflowFn } = {}
) {
  const cwd = track(mkdtempSync(join(tmpdir(), 'failure-text-')));
  const { block, ...dag } = options;
  if (block !== undefined) {
    mkdirSync(join(cwd, '.archon', 'workflows'), { recursive: true });
    writeFileSync(join(cwd, '.archon', 'workflows', 'block.yaml'), block);
  }
  const store = createMockStore();
  const platform = createMockPlatform();
  const live: unknown[] = [];
  const logged: string[] = [];
  setLogSink(line => logged.push(line));
  const run = makeWorkflowRun(`failure-text-${crypto.randomUUID()}`);
  const unsubscribe = getWorkflowEventEmitter().subscribe(event => {
    live.push(event);
  });
  try {
    await executeDagWorkflow(
      dagOptions({
        deps: createMockDeps(store),
        platform,
        cwd,
        workflow: { name: 'failing', ...workflow },
        workflowRun: run,
        ...dag,
        config: { ...minimalConfig, envVars, protectedCredentialValues: Object.values(envVars) },
      })
    );
  } finally {
    unsubscribe();
  }
  const transcript = join(cwd, 'logs', `${run.id}.jsonl`);
  const failures = (events: readonly { event_type: string }[]) =>
    events.filter(event => event.event_type.endsWith('_failed'));
  return {
    fanOut: JSON.stringify(
      persistedEvents(store).filter(
        event => event.event_type === 'node_completed' && event.step_name === 'fan'
      )
    ),
    recorded: JSON.stringify(failures(persistedEvents(store))),
    runError: JSON.stringify(store.failWorkflowRun.mock.calls),
    transcript: existsSync(transcript)
      ? readFileSync(transcript, 'utf8')
          .split('\n')
          .filter(line => /"type":"(node|workflow)_error"|"stderr_tail"/.test(line))
          .join('\n')
      : '',
    chat: deliveredMessages(platform).join('\n'),
    live: JSON.stringify(live.filter(event => /_failed"/.test(JSON.stringify(event)))),
    log: logged.join(''),
  };
}

const say = {
  id: 'say',
  kind: 'exec',
  runtime: 'sh',
  script: 'printf %s "$PROJECT_VALUE"',
} as const;
const quote = {
  id: 'quote',
  kind: 'exec',
  runtime: 'bun',
  script: '$say.output',
  depends_on: ['say'],
} as const;

describe('the text of a failure', () => {
  it.each([
    ['a node', [say, quote]],
    [
      'a loop body',
      [
        {
          id: 'rounds',
          kind: 'loop_group',
          loop_group: { max_iterations: 1, until_bash: 'true', nodes: [say, quote] },
        },
      ],
    ],
  ] as const)('of %s shows no secret an upstream output supplied', async (_name, nodes) => {
    const texts = await runFailing({ nodes: nodes as unknown as TestWorkflowDefinition['nodes'] });
    for (const [place, text] of Object.entries(texts)) {
      expect(text, place).not.toContain(SECRET);
      if (place !== 'log' && place !== 'fanOut') expect(text, place).toContain('[REDACTED]');
    }
  });

  it('of a command bash prints shows no secret that holds a quote', async () => {
    const secret = `synthetic'quoted"4353`;
    const texts = await runFailing(
      {
        nodes: [
          say,
          { ...say, id: 'use', script: 'set -x; : $say.output; exit 3', depends_on: ['say'] },
        ],
      },
      { PROJECT_VALUE: secret }
    );
    for (const place of ['recorded', 'runError', 'transcript', 'chat', 'live'] as const) {
      expect(texts[place], place).toContain('[REDACTED]');
      expect(texts[place], place).not.toMatch(/synthetic|quoted|4353/);
    }
  });

  it('of a completed run whose result does not read shows no secret', async () => {
    const texts = await runFailing({
      returns: 'last',
      result: { waits: 'waits' },
      nodes: [
        {
          ...say,
          id: 'last',
          // Two waits on one event: only the completion refuses that, and its message names the event.
          script: `printf '{"waits":[{"event":"%s","about":"a","within_minutes":1},{"event":"%s","about":"b","within_minutes":1}]}' "$PROJECT_VALUE" "$PROJECT_VALUE"`,
          output_format: { type: 'object', properties: { waits: { type: 'array' } } },
        },
      ],
    });
    for (const place of ['runError', 'transcript', 'chat', 'live'] as const) {
      expect(texts[place], place).toContain('[REDACTED]');
      expect(texts[place], place).not.toContain(SECRET);
    }
  });

  it('of a loop iteration shows no secret the provider repeats', async () => {
    mockSendQueryDag.mockImplementation(async function* () {
      yield {
        type: 'result',
        isError: true,
        errors: [`refused ${SECRET}`],
        failure: { class: 'auth', evidence: `refused ${SECRET}` },
      };
    });
    const texts = await runFailing({
      nodes: [
        {
          id: 'work',
          kind: 'loop',
          loop: { fresh_context: false, prompt: 'Work.', until_bash: 'false', max_iterations: 1 },
        },
      ],
    });
    expect(texts.recorded).toContain('loop_iteration_failed');
    // The node event stores the provider's evidence beside the message built from it.
    expect(texts.recorded).toContain('"evidence":"refused [REDACTED]"');
    expect(texts.log).toContain('refused [REDACTED]');
    for (const place of ['recorded', 'runError', 'transcript', 'live', 'log'] as const)
      expect(texts[place], place).not.toContain(SECRET);
  });

  it('of an agent node shows no secret the provider repeats', async () => {
    mockSendQueryDag.mockImplementation(async function* () {
      yield* [];
      throw new Error('gateway error', { cause: new Error(`invalid key ${SECRET}`) });
    });
    const texts = await runFailing({
      nodes: [{ id: 'work', kind: 'agent', source: { kind: 'inline', prompt: 'Work.' } }],
    });
    expect(texts.log).toContain('invalid key [REDACTED]');
    for (const place of ['recorded', 'runError', 'transcript', 'chat', 'live', 'log'] as const)
      expect(texts[place], place).not.toContain(SECRET);
  });

  const agentWork = { kind: 'agent', source: { kind: 'inline', prompt: 'Work.' } };
  const loopWork = {
    kind: 'loop',
    loop: { fresh_context: false, prompt: 'Work.', until_bash: 'true', max_iterations: 1 },
  };

  /** Run `work` on Claude Opus: `firstAttempt` fails, the retry succeeds. Returns the chat's retry notice. */
  async function retryNotice(work: object, firstAttempt: () => MessageChunk): Promise<string> {
    let attempts = 0;
    mockSendQueryDag.mockImplementation(async function* () {
      if (++attempts === 1) {
        yield firstAttempt();
        return;
      }
      yield { type: 'agent_message_chunk', text: 'Done.' };
      yield { type: 'result', sessionId: 'session' };
    });
    const node = {
      id: 'work',
      provider: 'claude',
      model: 'opus',
      retry: { max_attempts: 1, delay_ms: 1 },
      ...work,
    };
    const { chat } = await runFailing({
      nodes: [node] as unknown as TestWorkflowDefinition['nodes'],
    });
    expect(attempts).toBe(2);
    return chat.slice(chat.indexOf('⚠️'));
  }

  it.each([
    ['an agent node', agentWork],
    ['a loop iteration', loopWork],
  ])(
    'of a retried attempt of %s names what it ran on and why, without a secret',
    async (_name, work) => {
      const notice = await retryNotice(work, () => ({
        type: 'result',
        isError: true,
        errors: [`refused ${SECRET}`],
        failure: { class: 'transient', evidence: `refused ${SECRET}` },
      }));
      for (const fact of ['claude', 'opus', 'refused [REDACTED]']) expect(notice).toContain(fact);
      expect(notice).not.toContain(SECRET);
    }
  );

  it('of a retried attempt without any text names its class', async () => {
    const notice = await retryNotice(
      { ...agentWork, retry: { max_attempts: 1, delay_ms: 1, on_error: 'all' } },
      () => {
        throw new Error('');
      }
    );
    for (const fact of ['claude', 'opus', 'unknown']) expect(notice).toContain(fact);
  });

  describe('of a fan-out slot that failed before it had a node record', () => {
    const list = { ...say, id: 'list' };

    it('shows no secret in the marker an include: fan-out leaves for later nodes', async () => {
      const { fanOut } = await runFailing(
        {
          nodes: [
            { ...list, script: `printf '["it%ss %s"]' "'" "$PROJECT_VALUE"` },
            {
              id: 'fan',
              kind: 'compose_fan_out',
              include: 'block',
              depends_on: ['list'],
              fan_out: { items: '$list.output', as: 'item', max_parallel: 1, join: 'all_done' },
            },
          ],
        },
        undefined,
        {
          // The item's apostrophe makes this condition unreadable, so the block never composes.
          block: `name: block
description: a condition on the item
inputs: { item: { required: true } }
nodes:
  - { id: first, bash: echo x }
  - { id: second, depends_on: [first], when: "$first.output == '$INPUTS.item'", bash: echo y }
`,
        }
      );
      expect(fanOut).toContain('archon_failed');
      expect(fanOut).toContain("it's [REDACTED]");
      expect(fanOut).not.toContain(SECRET);
    });

    it('shows no secret in the marker and slot record of a workflow: fan-out', async () => {
      const { fanOut } = await runFailing(
        {
          nodes: [
            { ...list, script: `printf '["a","b"]'` },
            {
              id: 'fan',
              kind: 'workflow',
              workflow: 'child',
              depends_on: ['list'],
              fan_out: { items: '$list.output', max_parallel: 1, join: 'all_done' },
            },
          ],
        },
        undefined,
        {
          runChildWorkflow: async ({ childIndex }) =>
            childIndex === 0
              ? { childRunId: 'child-0', status: 'completed', output: 'ok' }
              : { childRunId: '', status: 'failed', error: `refused ${SECRET}` },
        }
      );
      expect(fanOut).toContain('not_started');
      expect(fanOut.split('refused [REDACTED]').length - 1).toBeGreaterThanOrEqual(2);
      expect(fanOut).not.toContain(SECRET);
    });
  });

  it('keeps the exit code readable when a project variable is as short as it', async () => {
    const { recorded } = await runFailing(
      { nodes: [{ ...say, script: 'echo "flag=$FLAG"; exit 1' }] },
      { FLAG: '1' }
    );
    expect(recorded).toContain('[exit 1]');
    expect(recorded).toContain('flag=[REDACTED]');
  });
});
