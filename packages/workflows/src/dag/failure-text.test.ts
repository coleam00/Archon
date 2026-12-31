// @archon-test-isolated
import { beforeEach, describe, expect, it } from 'bun:test';
import { existsSync, mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { trackTempRoots } from '@archon/paths/test-utils';
import { executeDagWorkflow } from '../dag-executor';
import { getWorkflowEventEmitter } from '../event-emitter';
import {
  createMockDeps,
  createMockPlatform,
  createMockStore,
  dagOptions,
  deliveredMessages,
  makeWorkflowRun,
  minimalConfig,
  mockLogger,
  mockSendQueryDag,
  persistedEvents,
  type TestWorkflowDefinition,
} from './test-utils';

const SECRET = 'synthetic-failure-secret-4353';
const track = trackTempRoots();

beforeEach(() => {
  mockSendQueryDag.mockClear();
  mockLogger.error.mockClear();
});

/** Run `nodes` with the secret as a project variable, and gather every text of its failure. */
async function runFailing(
  workflow: Omit<TestWorkflowDefinition, 'name'>,
  envVars: Record<string, string> = { PROJECT_VALUE: SECRET }
) {
  const cwd = track(mkdtempSync(join(tmpdir(), 'failure-text-')));
  const store = createMockStore();
  const platform = createMockPlatform();
  const live: unknown[] = [];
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
    recorded: JSON.stringify(failures(persistedEvents(store))),
    runError: JSON.stringify(store.failWorkflowRun.mock.calls),
    transcript: existsSync(transcript)
      ? readFileSync(transcript, 'utf8')
          .split('\n')
          .filter(line => /"type":"(node|workflow)_error"/.test(line))
          .join('\n')
      : '',
    chat: deliveredMessages(platform).join('\n'),
    live: JSON.stringify(live.filter(event => /_failed"/.test(JSON.stringify(event)))),
    log: JSON.stringify(mockLogger.error.mock.calls),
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
      if (place !== 'log') expect(text, place).toContain('[REDACTED]');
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
      yield* [];
      throw new Error(`refused ${SECRET}`);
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
    expect(texts.recorded).toContain('refused [REDACTED]');
    for (const place of ['recorded', 'runError', 'transcript', 'chat', 'live'] as const)
      expect(texts[place], place).not.toContain(SECRET);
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
