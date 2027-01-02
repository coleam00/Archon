// @archon-test-isolated
/**
 * Signed messages through the CLI's operation dispatch: two that name one item run on it, and
 * `archon start retry --same-fault` starts the messages an event binding refused, by the command
 * attention prints once the rule is corrected, and says of each one whose start does not run why.
 * Real git and SQLite, signed messages, the bundled Standard Webhooks source; every start runs in
 * this process.
 */
import { describe, expect, test } from 'bun:test';
import { createHmac } from 'node:crypto';
import { existsSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { trackTempRoots } from '@archon/paths/test-utils';
import type { StartRetryResult } from '@archon/core/operations/start-operations';
import { makeFixture, settledRuns, type Fixture } from '../test-support/checkout-handoff-fixture';
import { route } from '../test-support/cli-route';

const track = trackTempRoots();
const SECRET = `whsec_${Buffer.from('retry-messages-secret').toString('base64')}`;
const TWO = [{ name: 'ada' }, { name: 'bo' }];

function addWorkflow(fixture: Fixture, name: string): void {
  writeFileSync(
    join(fixture.repo, '.archon', 'workflows', `${name}.yaml`),
    `name: ${name}
description: Greet.
inputs:
  name: { required: true }
nodes:
  - id: say
    bash: printf '%s' "$INPUTS_NAME"
`
  );
  fixture.git('add', '.');
  fixture.git('commit', '-qm', name);
  fixture.git('push', '-q', 'origin', 'main');
}

function signed(body: object) {
  const id = crypto.randomUUID();
  const at = String(Math.floor(Date.now() / 1000));
  const text = JSON.stringify(body);
  const signature = createHmac('sha256', Buffer.from(SECRET.slice(6), 'base64'))
    .update(`${id}.${at}.${text}`)
    .digest('base64');
  return {
    body: text,
    headers: {
      'webhook-id': id,
      'webhook-timestamp': at,
      'webhook-signature': `v1,${signature}`,
    },
    receivedAt: new Date().toISOString(),
  };
}

interface Rule {
  inputMapping: Record<string, string>;
  item?: { field: string; prefix: string };
  workflowName?: string;
  overlap?: string;
  capacity?: number;
}

/** A fixture with the workflow `greet`; `rule` writes its one event binding, `receive` sends. */
async function messageFixture(label: string) {
  const fixture = await makeFixture(track, label, `printf '{"outcome": "pass"}'`);
  addWorkflow(fixture, 'greet');
  const events = join(fixture.home, 'events');
  const whoami = await fixture.cli(route.trigger, ['trigger', 'whoami']);
  const {
    triggerHost: { hostId },
    runAsUserId,
  } = JSON.parse(whoami.stdout) as { triggerHost: { hostId: string }; runAsUserId: string };
  const rule = ({ workflowName = 'greet', overlap = 'queue', capacity = 5, ...mapping }: Rule) =>
    fixture.outside(async () => {
      const { writeEventFiles } = await import('@archon/core/workflows/event-files.test-fixture');
      await writeEventFiles(
        [
          {
            sourceInstanceId: 'orders',
            module: 'archon:standard-webhooks',
            config: { version: 1, signingSecretEnv: 'RETRY_MESSAGES_SECRET' },
            bindings: [
              {
                binding: {
                  bindingId: 'greet',
                  hostId,
                  runAsUserId,
                  resource: 'greet',
                  capacity,
                  overlap,
                  launch: {
                    cwd: fixture.repo,
                    workflowName,
                    inputs: {},
                    isolation: { kind: 'default' },
                  },
                  ...mapping,
                },
              },
            ],
          },
        ],
        events
      );
    });
  const receive = (messages: readonly ReturnType<typeof signed>[]) =>
    fixture.outside(async () => {
      const { loadTestSourceHost } = await import(
        '@archon/core/workflows/event-files.test-fixture'
      );
      const { bundledSourcePlugins } = await import('@archon/adapters/sources/bundled');
      const { createWorkflowStore } = await import('@archon/core/workflows/store-adapter');
      const { sourceBells } = await import('@archon/core/db/source-bells');
      const store = createWorkflowStore();
      process.env.RETRY_MESSAGES_SECRET = SECRET;
      try {
        const host = await loadTestSourceHost(
          events,
          {
            acceptReceipt: (input, keep) => store.acceptStartReceipt(input, keep),
            isKnownUser: async () => true,
            hasDeliveryReceipt: (source, id) => store.hasStartReceiptForDelivery(source, id),
            getReceipt: id => store.getStartReceipt(id),
            bells: sourceBells,
          },
          { bundled: bundledSourcePlugins }
        );
        for (const message of messages) await host.receive('orders', message);
      } finally {
        delete process.env.RETRY_MESSAGES_SECRET;
      }
    });
  return { fixture, hostId, rule, receive };
}

/**
 * A fixture whose rule refused each of `bodies` and then maps `/name`, with `fixed` changed too;
 * and the retry command attention prints for them.
 */
async function refusedMessages(
  label: string,
  bodies: readonly object[],
  fixed: Omit<Rule, 'inputMapping'> = {}
): Promise<{ fixture: Fixture; command: string[] }> {
  const { fixture, rule, receive } = await messageFixture(label);
  await rule({ inputMapping: { name: '/wrong' } });
  await receive(bodies.map(signed));
  await rule({ inputMapping: { name: '/name' }, ...fixed });
  const attention = await fixture.cli(route.attention, ['workflow', 'attention', '--all']);
  const command = /archon (start retry --start \S+ --same-fault)/.exec(attention.stdout)?.[1];
  if (command === undefined) throw new Error(attention.stdout);
  return { fixture, command: command.split(' ') };
}

type NotStarted = Extract<StartRetryResult, { notStarted: unknown }>['notStarted'];

/** The commands the text output names for the starts that do not run, as arguments. */
const named = (stdout: string): string[][] =>
  [...stdout.matchAll(/^ {2}message \S+, now start \S+: archon (.*)$/gm)].map(match =>
    (match[1] ?? '').split(' ')
  );

const statuses = async (fixture: Fixture, count: number) =>
  (await settledRuns(fixture, count)).map(run => run.status);

test('two messages with the same value are two runs on one item, and one sent twice is one run', async () => {
  const { fixture, hostId, rule, receive } = await messageFixture('messages-item');
  await rule({ inputMapping: { name: '/name' }, item: { field: 'name', prefix: 'mail-' } });
  const first = signed({ name: 'ada' });
  await receive([first, first, signed({ name: 'ada' })]);
  const drained = await fixture.cli(route.trigger, ['trigger', 'drain', '--host', hostId]);
  expect(drained.exitCode, drained.stderr).toBe(0);
  expect(await statuses(fixture, 2)).toEqual(['completed', 'completed']);
  expect(
    fixture.rows(
      `SELECT i.key, count(*) AS runs FROM remote_agent_workflow_runs r
       JOIN remote_agent_items i ON i.id = r.item_id GROUP BY i.id`
    )
  ).toEqual([{ key: 'mail-ada', runs: 2 }]);
});

describe('the messages an event binding refused for one fault', () => {
  test('--same-fault starts those that fit the corrected rule, counts the others and exits 1 for them', async () => {
    const { fixture, command } = await refusedMessages('messages', [
      { name: 'ada' },
      { name: 'bo' },
      { other: 'cy' },
    ]);
    const retried = await fixture.cli(route.retry, command);
    expect(retried.exitCode, retried.stderr).toBe(1);
    expect(retried.stdout).toContain('2 started and 1 did not');
    expect(retried.stdout).toContain('reads /name, which the message does not have');
    expect(await statuses(fixture, 2)).toEqual(['completed', 'completed']);
    expect(fixture.rows('SELECT receipt_id FROM remote_agent_kept_messages')).toHaveLength(1);
  });

  test('a start a fault stopped before it began is not counted as started, and names the drain that prepares it', async () => {
    const { fixture, command } = await refusedMessages('messages-fault', TWO);
    // The triggers directory cannot be listed while a file is in its place.
    const triggers = join(fixture.home, 'triggers');
    const away = `${triggers}-away`;
    if (existsSync(triggers)) renameSync(triggers, away);
    writeFileSync(triggers, '');
    const retried = await fixture.cli(route.retry, command);
    rmSync(triggers);
    if (existsSync(away)) renameSync(away, triggers);
    expect(retried.exitCode, retried.stderr).toBe(1);
    expect(retried.stdout).toContain('0 started and 2 did not');
    expect(retried.stdout).toContain('Nothing that runs on this install tries it again');
    expect(retried.stdout).toContain('ENOTDIR');

    const [drain, ...others] = named(retried.stdout);
    expect(others).toEqual([drain ?? []]);
    const drained = await fixture.cli(route.trigger, drain ?? []);
    expect(drained.exitCode, drained.stderr).toBe(0);
    expect(await statuses(fixture, 2)).toEqual(['completed', 'completed']);
  });

  test('a start its preparation refused is named by the receipt that holds it, with the retry that starts it', async () => {
    const { fixture, command } = await refusedMessages('messages-refused', TWO, {
      workflowName: 'absent',
    });
    const retried = await fixture.cli(route.retry, [...command, '--json']);
    expect(retried.exitCode, retried.stderr).toBe(1);
    const { started, notStarted } = JSON.parse(retried.stdout) as {
      started: unknown[];
      notStarted: NotStarted;
    };
    expect(started).toEqual([]);
    expect(notStarted).toHaveLength(2);
    const listed = await fixture.cli(route.trigger, ['trigger', 'list', '--limit', '1000']);
    for (const { start } of notStarted) expect(listed.stdout).toContain(start?.command ?? '-');
    addWorkflow(fixture, 'absent');
    // Attention lists only the newest of them; the commands the retry named start both.
    for (const { receiptId, start } of notStarted) {
      expect(start?.receiptId).not.toBe(receiptId);
      const again = (start?.command ?? '').split(' ').slice(1);
      expect(again).toContain(start?.startId ?? '');
      const fixed = await fixture.cli(route.retry, again);
      expect(fixed.exitCode, fixed.stderr).toBe(0);
    }
    expect(await statuses(fixture, 2)).toEqual(['completed', 'completed']);
  });

  test('a rule that skips when its resource is full starts one, and says that the other is gone and where its inputs are', async () => {
    const { fixture, command } = await refusedMessages('messages-skip', TWO, {
      overlap: 'skip',
      capacity: 1,
    });
    const retried = await fixture.cli(route.retry, command);
    expect(retried.exitCode, retried.stderr).toBe(1);
    expect(retried.stdout).toContain('1 started and 1 did not');
    expect(retried.stdout).toContain('gone for good');
    // Nothing of them is in attention, so the command does not send its reader there.
    expect(retried.stdout).not.toContain('archon workflow attention');
    const shown = [];
    for (const inspect of named(retried.stdout))
      shown.push((await fixture.cli(route.start, inspect)).stdout);
    expect(shown).toEqual([expect.stringContaining('bo')]);
  });
});
