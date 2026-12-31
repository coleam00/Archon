import { describe, expect, test } from 'bun:test';
import { holdTurnEnd, OpenSubtasks } from './turn-end-hold';

const GAP_MS = 40;
const STRUCTURED = { structuredOutput: true };
const TEXT_ONLY = { structuredOutput: false };

const settle = (ms: number): Promise<void> => new Promise(resolve => setTimeout(resolve, ms));

function setup({ structuredOutput }: { structuredOutput: boolean }) {
  const subtasks = new OpenSubtasks();
  const sent: string[] = [];
  const hooks = holdTurnEnd({
    subtasks,
    structuredOutput,
    send: text => sent.push(text),
    firstQuestionMs: GAP_MS,
  });
  const run = async (event: 'PostToolUse' | 'Stop', signal = new AbortController().signal) => {
    const hook = hooks[event][0]?.hooks[0];
    if (!hook) throw new Error(`no ${event} hook`);
    return (await hook({ hook_event_name: event } as never, undefined, { signal })) as {
      continue?: boolean;
      decision?: string;
      reason?: string;
    };
  };
  const report = (
    taskId: string,
    status: 'started' | 'running' | 'completed',
    taskType?: string,
    description?: string
  ) => {
    subtasks.track({ type: 'subtask', taskId, status, taskType, description });
  };
  return {
    sent,
    report,
    answer: () => run('PostToolUse'),
    stop: (signal?: AbortSignal) => run('Stop', signal),
  };
}

/** Whether a hook call is still waiting. */
async function pending(call: Promise<unknown>): Promise<boolean> {
  return (
    (await Promise.race([call.then(() => 'done'), settle(0).then(() => 'waiting')])) !== 'done'
  );
}

describe('holdTurnEnd', () => {
  for (const mode of [STRUCTURED, TEXT_ONLY]) {
    describe(mode.structuredOutput ? 'with structured output' : 'without structured output', () => {
      test('a turn that ended in text goes back with a question naming the open command', async () => {
        const { report, stop, sent } = setup(mode);
        report('sh1', 'started', 'local_bash', 'Run the tests');
        const { decision, reason } = await stop();
        expect(decision).toBe('block');
        expect(reason).toContain('sh1 (Run the tests): open for less than a minute');
        expect(sent).toEqual([]);
      });

      test('a command that closes in time is not asked about', async () => {
        const { report, stop, sent } = setup(mode);
        report('sh1', 'started', 'local_bash', 'Run the tests');
        const held = stop();
        report('sh1', 'completed');
        const { decision, reason } = await held;
        expect(decision).toBe(mode.structuredOutput ? 'block' : undefined);
        expect(reason ?? '').not.toContain('sh1');
        expect(sent).toEqual([]);
      });
    });
  }

  test('a turn that ended in a structured answer gets the question on the session input', async () => {
    const { report, answer, stop, sent } = setup(STRUCTURED);
    report('sh1', 'started', 'local_bash', 'Run the tests');
    await answer();
    expect(await stop()).toEqual({ continue: true });
    expect(sent).toEqual([expect.stringContaining('sh1 (Run the tests)')]);
    // The answer belongs to the turn it ended; the next one ended in text.
    expect((await stop()).decision).toBe('block');
    expect(sent).toHaveLength(1);
  });

  test.each(['local_agent', undefined])(
    'a task of type %p is waited for without a question',
    async taskType => {
      const { report, stop, sent } = setup(STRUCTURED);
      report('helper', 'started', taskType);
      const held = stop();
      await settle(GAP_MS * 3);
      expect(await pending(held)).toBe(true);
      report('helper', 'completed');
      expect((await held).reason).not.toContain('helper:');
      expect(sent).toEqual([]);

      const textOnly = setup(TEXT_ONLY);
      textOnly.report('helper', 'started', taskType);
      expect(await textOnly.stop()).toEqual({ continue: true });
    }
  );

  test('a command beside a helper is asked about only after the helper closed', async () => {
    const { report, stop } = setup(STRUCTURED);
    report('helper', 'started', 'local_agent');
    report('sh1', 'started', 'local_bash');
    const held = stop();
    await settle(GAP_MS * 3);
    expect(await pending(held)).toBe(true);
    const closedAt = performance.now();
    report('helper', 'completed');
    expect((await held).reason).toContain('sh1');
    expect(performance.now() - closedAt).toBeGreaterThanOrEqual(GAP_MS - 2);
  });

  test('a progress event without a type leaves a shell a shell', async () => {
    const { report, stop } = setup(STRUCTURED);
    report('sh1', 'started', 'local_bash', 'Run the tests');
    report('sh1', 'running');
    expect((await stop()).reason).toContain('sh1 (Run the tests)');
  });

  test('an agent that waits is asked at doubling gaps, and a new command starts over', async () => {
    const { report, stop } = setup(STRUCTURED);
    const heldMs = async (): Promise<number> => {
      const start = performance.now();
      expect((await stop()).decision).toBe('block');
      return performance.now() - start;
    };
    report('sh1', 'started', 'local_bash');
    await heldMs();
    expect(await heldMs()).toBeGreaterThanOrEqual(GAP_MS * 2 - 2);
    expect(await heldMs()).toBeGreaterThanOrEqual(GAP_MS * 4 - 2);
    report('sh2', 'started', 'local_bash');
    expect(await heldMs()).toBeLessThan(GAP_MS * 8);
    // Waiting on is a hold like the first: the end of the commands releases it.
    const held = stop();
    report('sh1', 'completed');
    report('sh2', 'completed');
    expect((await held).reason).not.toContain('sh1');
  });

  test('an abort during the wait releases the turn end without a question', async () => {
    const { report, stop, sent } = setup(STRUCTURED);
    report('sh1', 'started', 'local_bash');
    const aborted = new AbortController();
    const held = stop(aborted.signal);
    aborted.abort();
    expect(await held).toEqual({ continue: true });
    expect(sent).toEqual([]);
  });
});
