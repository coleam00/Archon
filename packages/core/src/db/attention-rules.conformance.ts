/**
 * Conformance for attention rules on the SQL stores, run by the SQLite and PostgreSQL integration
 * tests: one start for everything new, whoever looks; none while a start of the rule is at work or
 * in its gap; none for the rule's own work, another project's or a removed rule; and nothing lost
 * when a start is refused. What one look makes of a list is `workflows/attention-rules.test.ts`.
 */
import { expect, spyOn, test } from 'bun:test';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { canonicalPath } from '@archon/paths/canonical-path';
import { removeTempTree } from '@archon/paths/test-utils';
import type { AttentionChange } from '@archon/workflows/schemas/attention-trigger';
import { RESOURCE_START_METADATA_KEY } from '@archon/workflows/schemas/resource-start';
import { AttentionRuleMovedError } from '@archon/workflows/schemas/attention-rule';
import {
  CONFORMANCE_CODEBASE_ID,
  CONFORMANCE_CONVERSATION_ID,
  resourceStartFixtures,
} from '@archon/workflows/store-conformance';
import { startRunLiveOwner } from '../services/run-live-owner';
import { type AttentionRules, attentionRules } from '../workflows/attention-rules';
import { placeClockFile } from '../workflows/clock-rules.test-fixture';
import { fireBinding } from '../workflows/fire-binding';
import { retryRefusedStart } from '../workflows/retry-start';
import { createWorkflowHostStore } from '../workflows/sql-host';
import { getTriggersPath, readWatchedBindings } from '../workflows/trigger-files';
import { ask, type Harness } from './item-asks.conformance';
import { prepareRestart } from './item-failures.conformance';
import { acceptRestart } from './refused-restart-stops.conformance';

const HOUR = 3600;
const every = () => true;
const later = (seconds: number): Date => new Date(Date.now() + seconds * 1000);

interface At {
  harness: Harness;
  /** Register the rule, in the conformance project. */
  addRule(minIntervalSeconds?: number): Promise<void>;
  /** One look by a process that just started, as a one-shot wake or a waker back after hours is. */
  look(now?: Date): ReturnType<AttentionRules['look']>;
  rules(signal?: Harness['store']['subscribeAttention']): Promise<AttentionRules>;
  /** What the latest start was told of. */
  told(): Promise<AttentionChange[]>;
  starts(): Promise<number>;
  /** Prepare the rule's latest start, or that of `receiptId`: its run, claimed. */
  runIt(receiptId?: string): Promise<string>;
  /** Look, and refuse the start that look records: its receipt. */
  refuseNext(): Promise<string>;
  /** Start for a new question, and refuse that start: its receipt. */
  refuseOne(): Promise<string>;
  /** Fire the rule by hand, which is told of nothing. */
  fireByHand(): Promise<void>;
  /** A run, on item `item` if given, that says it runs while no process holds it: listed as `owner_lost`. */
  loseOwner(item?: string): Promise<string>;
  /** An operator's retry of a refused start: the retry's receipt. */
  retry(receiptId: string): Promise<string>;
  /** A run of some workflow on item `item` that ends leaving one question. */
  leaveAsk(item: string, codebaseId?: string): Promise<void>;
  otherProject: string;
}

export function describeSqlAttentionRuleConformance(makeHarness: () => Promise<Harness>): void {
  const attentionRule = (name: string, body: (at: At) => Promise<void>): void => {
    test(`attention rule: ${name}`, async () => {
      const harness = await makeHarness();
      const { store, db } = harness;
      const saved = process.env.ARCHON_HOME;
      const home = await canonicalPath(
        await mkdtemp(join(tmpdir(), 'archon-attention-conformance-'))
      );
      process.env.ARCHON_HOME = home;
      try {
        const [project, other] = [join(home, 'project'), join(home, 'other')];
        await mkdir(project);
        await mkdir(other);
        await db.query(
          "UPDATE remote_agent_codebases SET default_cwd = $1, kind = 'folder' WHERE id = $2",
          [project, CONFORMANCE_CODEBASE_ID]
        );
        const otherProject = crypto.randomUUID();
        await db.query(
          "INSERT INTO remote_agent_codebases (id, name, default_cwd, kind) VALUES ($1, 'other', $2, 'folder')",
          [otherProject, other]
        );
        const records = createWorkflowHostStore();
        const user = await records.users.findOrCreateUserByPlatformIdentity('cli', 'operator');
        if (!user) throw new Error('Expected a user');
        const host = { deps: { store }, records } as Parameters<typeof attentionRules>[0];
        const rules = async (signal?: typeof store.subscribeAttention) => {
          const made = await attentionRules(host, every, signal);
          made.follow((await readWatchedBindings(getTriggersPath())).attention);
          return made;
        };
        const latest = async () => {
          const memory = await store.readAttentionRule('look');
          const id = memory?.lastStart?.receiptId;
          const receipt = id === undefined ? null : await store.getStartReceipt(id);
          if (receipt === null) throw new Error('Expected a start of the rule');
          return receipt;
        };
        const at: At = {
          harness,
          otherProject,
          rules,
          addRule: async (minIntervalSeconds = HOUR) =>
            void (await placeClockFile(home, {
              runAsUserId: user.id,
              name: 'look',
              cwd: project,
              attention: { minIntervalSeconds, input: 'changes' },
            })),
          look: async now => (await rules()).look(now),
          told: async () =>
            ((await latest()).bindings[0]?.intent?.eventInputs?.changes ??
              []) as unknown as AttentionChange[],
          starts: async () =>
            (await store.listStartReceipts(50)).filter(
              ({ sourceInstanceId }) => sourceInstanceId === 'look'
            ).length,
          refuseNext: async () => {
            const [first] = (await at.look()).started;
            if (!first) throw new Error('Expected a start');
            const owned = { receiptId: first.receiptId, bindingId: 'look', ownerId: 'owner' };
            await store.claimStartBindingPreparation(owned);
            await store.failStartBindingPreparation({
              ...owned,
              error: 'workflow_unknown',
              refusal: 'workflow_unknown',
            });
            expect((await latest()).bindings[0]?.status).toBe('rejected');
            return first.receiptId;
          },
          refuseOne: async () => {
            await at.leaveAsk('one');
            return at.refuseNext();
          },
          fireByHand: async () => {
            const [rule] = (await readWatchedBindings(getTriggersPath())).attention;
            if (!rule) throw new Error('Expected the rule');
            const { file, config } = rule;
            await fireBinding(host, { file, config, eventInputs: undefined, caller: null });
          },
          loseOwner: async item => {
            const run = await store.createWorkflowRun({
              workflow_name: 'plan',
              user_message: '',
              codebase_id: CONFORMANCE_CODEBASE_ID,
              item_key: item,
            });
            await store.claimPendingWorkflowRun(run.id);
            return run.id;
          },
          retry: async receiptId => {
            const retried = await retryRefusedStart(
              host,
              async () => ({ kind: 'not_kept' }),
              receiptId
            );
            if (retried.kind !== 'retried') throw new Error(retried.message);
            return retried.receiptId;
          },
          runIt: async receiptId => {
            const owned = {
              receiptId: receiptId ?? (await latest()).id,
              bindingId: 'look',
              ownerId: 'owner',
            };
            const { launch } = resourceStartFixtures(
              CONFORMANCE_CODEBASE_ID,
              CONFORMANCE_CONVERSATION_ID
            );
            const prepared = launch();
            await store.claimStartBindingPreparation(owned);
            await store.completeStartBindingPreparation({
              ...owned,
              launch: {
                ...prepared,
                run: {
                  ...prepared.run,
                  metadata: {
                    [RESOURCE_START_METADATA_KEY]: {
                      receiptId: owned.receiptId,
                      bindingId: 'look',
                    },
                  },
                },
              },
            });
            await store.claimPendingWorkflowRun(prepared.run.id);
            return prepared.run.id;
          },
          leaveAsk: async (item, codebase_id = CONFORMANCE_CODEBASE_ID) => {
            const run = await store.createWorkflowRun({
              workflow_name: 'plan',
              user_message: '',
              codebase_id,
              item_key: item,
            });
            // Alive while it runs, as a real run is: a look in between must not find its owner lost.
            const owner = await startRunLiveOwner(run.id);
            try {
              await store.claimPendingWorkflowRun(run.id);
              await store.completeWorkflowRun(run.id, { duration_ms: 1 }, undefined, {
                asks: [ask(`What about ${item}?`)],
              });
            } finally {
              await owner.close();
            }
          },
        };
        await body(at);
      } finally {
        if (saved === undefined) delete process.env.ARCHON_HOME;
        else process.env.ARCHON_HOME = saved;
        await harness.close();
        await removeTempTree(home);
      }
    });
  };

  attentionRule(
    'one start tells of everything new, and the next waits for the run to end and the gap',
    async ({ harness: { store, db }, addRule, look, told, starts, runIt, leaveAsk }) => {
      await leaveAsk('before');
      await db.query("UPDATE remote_agent_item_asks SET created_at = '2026-01-01 00:00:00'");
      await addRule();
      // Opened after the rule was added, though no look came between.
      await leaveAsk('one');
      // Under a hold the start is recorded and waits, as any start does.
      await store.setHold({ target: { scope: 'install' }, setBy: 'operator', reason: null });
      expect((await look(later(60))).started).toMatchObject([
        { bindingId: 'look', hostId: 'clock-host', changes: 1 },
      ]);
      const changes = await told();
      expect(changes).toEqual([
        { kind: 'ask', ref: expect.any(String), project: expect.any(String), item: 'one' },
      ]);
      // The start itself moved attention; looking again rests, whatever the time.
      const rested = await store.readAttentionRule('look');
      expect((await look(later(2 * HOUR))).started).toEqual([]);
      expect(await store.readAttentionRule('look')).toEqual(rested);

      await store.withdrawHold({ scope: 'install' });
      await leaveAsk('two');
      const run = await runIt();
      await leaveAsk('three');
      expect((await look(later(2 * HOUR))).started).toEqual([]);
      await store.completeWorkflowRun(run, { duration_ms: 1 });
      expect((await look()).started).toEqual([]);
      expect((await look(later(HOUR + 5))).started).toMatchObject([{ changes: 2 }]);
      expect((await told()).map(({ item }) => item)).toEqual(['two', 'three']);
      expect(await starts()).toBe(2);
    }
  );

  attentionRule(
    'what opens in the gap starts one run when the gap ends, and nothing before',
    async ({ harness: { store }, addRule, look, told, starts, runIt, leaveAsk }) => {
      await addRule();
      await look();
      await leaveAsk('first');
      await look();
      await store.completeWorkflowRun(await runIt(), { duration_ms: 1 });
      const five = ['a', 'b', 'c', 'd', 'e'];
      for (const item of five) await leaveAsk(item);
      const startedAt = Date.parse((await store.readAttentionRule('look'))?.lastStart?.at ?? '');
      const after = (seconds: number) => look(new Date(startedAt + seconds * 1000));
      expect((await after(HOUR / 2)).started).toEqual([]);
      expect((await after(HOUR)).started).toMatchObject([{ changes: 5 }]);
      expect((await told()).map(({ item }) => item).sort()).toEqual(five);
      expect(await starts()).toBe(2);
    }
  );

  attentionRule(
    'an entry that closes and reopens starts the rule again',
    async ({ harness, addRule, look, told, starts, runIt }) => {
      const { store } = harness;
      const pass = () => look(later(2 * HOUR));
      await addRule();
      await look();
      const failed = await store.createWorkflowRun({
        workflow_name: 'plan',
        user_message: '',
        codebase_id: CONFORMANCE_CODEBASE_ID,
      });
      await store.claimPendingWorkflowRun(failed.id);
      await store.failWorkflowRun(failed.id, 'boom');
      expect((await look()).started).toMatchObject([{ changes: 1 }]);
      const before = await told();
      await store.completeWorkflowRun(await runIt(), { duration_ms: 1 });
      expect((await pass()).started).toEqual([]);
      // A restart hides the failure, so the list is empty; withdrawn, the failure is back.
      const receiptId = await acceptRestart(harness, failed.id);
      expect((await pass()).started).toEqual([]);
      expect((await store.readAttentionRule('look'))?.entries).toEqual([]);
      await store.withdrawStartBinding({
        receiptId,
        bindingId: 'restart',
        from: 'unprepared',
        act: { via: 'cli', by: null, byProof: null, fromRun: null },
      });
      expect((await pass()).started).toMatchObject([{ changes: 1 }]);
      expect(await told()).toEqual(before);
      expect(await starts()).toBe(2);
    }
  );

  attentionRule(
    'of two looks that see one change, one records the start',
    async ({ harness: { store }, addRule, look, starts, leaveAsk }) => {
      await addRule();
      await look();
      await leaveAsk('one');
      const looks = await Promise.all([look(), look(), look()]);
      expect(looks.flatMap(({ failures }) => failures)).toEqual([]);
      expect(looks.flatMap(({ started }) => started)).toHaveLength(1);
      expect(await starts()).toBe(1);

      const memory = await store.readAttentionRule('look');
      if (memory === null) throw new Error('Expected a memory');
      const receipt = await store.getStartReceipt(memory.lastStart?.receiptId ?? '');
      const intent = receipt?.bindings[0]?.intent;
      if (receipt === null || intent == null) throw new Error('Expected a start');
      const id = crypto.randomUUID();
      const late = store.acceptAttentionStart(
        {
          receipt: {
            id,
            sourceInstanceId: 'look',
            deliveryId: null,
            contentDigest: id,
            receivedAt: new Date().toISOString(),
            occurredAt: null,
            sourceActor: receipt.sourceActor,
          },
          outcome: 'matched',
          bindings: [intent],
        },
        { expectedRevision: memory.revision - 1, entries: [] }
      );
      await expect(late).rejects.toBeInstanceOf(AttentionRuleMovedError);
      expect(await store.getStartReceipt(id)).toBeNull();
      expect(await store.readAttentionRule('look')).toEqual(memory);
    }
  );

  attentionRule(
    "what the rule's runs need, those below and instead of them too, starts nothing",
    async ({ harness, addRule, look, starts, runIt, leaveAsk }) => {
      const { store } = harness;
      const pass = () => look(later(2 * HOUR));
      await addRule();
      await look();
      await leaveAsk('one');
      await look();
      const run = await runIt();
      const child = await store.createWorkflowRun({
        workflow_name: 'child',
        user_message: '',
        codebase_id: CONFORMANCE_CODEBASE_ID,
        parent_run_id: run,
      });
      await store.claimPendingWorkflowRun(child.id);
      await store.pauseWorkflowRunForWait(
        child.id,
        {
          owner: 'node',
          nodeId: 'decide',
          kind: 'attention',
          form: 'select',
          options: [{ id: 'apply' }, { id: 'discard' }],
          pauseId: 'decide-1',
          waitingSince: new Date().toISOString(),
          message: 'Apply the changes?',
        },
        { kind: 'started', stepName: 'decide' }
      );
      await pass();
      const entries = async () => (await store.readAttentionRule('look'))?.entries ?? [];
      expect(await entries()).toContainEqual(
        expect.objectContaining({ kind: 'ask', runId: child.id, standing: 'known' })
      );
      await store.cancelWorkflowRun(child.id);
      await store.failWorkflowRun(run, 'boom');
      expect((await pass()).started).toEqual([]);
      expect(await entries()).toContainEqual(
        expect.objectContaining({ kind: 'run_failed', runId: run, standing: 'known' })
      );

      // Its restart is the rule's work too: nothing starts beside it, nor for what it fails on.
      await leaveAsk('two');
      const receiptId = await acceptRestart(harness, run);
      expect((await pass()).started).toEqual([]);
      const again = (await prepareRestart(harness, receiptId, undefined, { of: run })).runId;
      await store.claimPendingWorkflowRun(again);
      expect((await pass()).started).toEqual([]);
      await store.failWorkflowRun(again, 'boom again');
      expect((await pass()).started).toMatchObject([{ changes: 1 }]);
      expect(await starts()).toBe(2);
    }
  );

  attentionRule(
    'a refused start of the rule starts nothing, and what it was told of is told again',
    async ({ addRule, look, told, starts, leaveAsk, refuseOne }) => {
      await addRule();
      await look();
      await refuseOne();
      expect((await look()).started).toEqual([]);
      await leaveAsk('two');
      expect((await look(later(HOUR + 5))).started).toMatchObject([{ changes: 2 }]);
      expect((await told()).map(({ kind, item }) => [kind, item])).toEqual([
        ['ask', 'one'],
        ['ask', 'two'],
      ]);
      expect(await starts()).toBe(2);
    }
  );

  attentionRule(
    'what a refused start was told of starts the rule later, when only another machine lists it now',
    async ({ harness: { store }, retry, ...at }) => {
      const { addRule, look, told, starts, runIt, leaveAsk, refuseNext, loseOwner } = at;
      await addRule();
      await look();
      const lost = await loseOwner();
      const refused = await refuseNext();
      expect(await told()).toMatchObject([{ kind: 'owner_lost', ref: lost }]);

      // This process as the other machine: the entry was listed elsewhere, and it cannot see it.
      const memory = await store.readAttentionRule('look');
      if (memory === null) throw new Error('Expected a memory');
      const entries = memory.entries.map(entry => ({ ...entry, host: 'elsewhere' }));
      expect(await store.saveAttentionRule('look', memory.revision, { ...memory, entries })).toBe(
        true
      );
      const owner = await startRunLiveOwner(lost);
      try {
        await leaveAsk('two');
        expect((await look(later(2 * HOUR))).started).toMatchObject([{ changes: 1 }]);
        expect(await told()).toMatchObject([{ kind: 'ask', item: 'two' }]);
      } finally {
        await owner.close();
      }
      // The next start took it over, so a retry cannot tell of it a second time.
      await expect(retry(refused)).rejects.toThrow();

      // The machine that lists it looks again.
      await store.completeWorkflowRun(await runIt(), { duration_ms: 1 });
      expect((await look(later(2 * HOUR))).started).toMatchObject([{ changes: 1 }]);
      expect(await told()).toMatchObject([{ kind: 'owner_lost', ref: lost }]);
      await store.completeWorkflowRun(await runIt(), { duration_ms: 1 });
      expect((await look(later(2 * HOUR))).started).toEqual([]);
      expect(await starts()).toBe(3);
    }
  );

  attentionRule(
    'what a refused start was told of starts the rule later, when its run did not read meanwhile',
    async ({ harness: { store, db }, ...at }) => {
      const { addRule, look, told, runIt, leaveAsk, refuseNext, loseOwner } = at;
      const setOrigin = (origin: string | null) =>
        db.query('UPDATE remote_agent_workflow_runs SET origin = $1 WHERE id = $2', [origin, lost]);
      await addRule();
      await look();
      const lost = await loseOwner();
      await refuseNext();

      await setOrigin(JSON.stringify({ conversationId: 7 }));
      await leaveAsk('two');
      expect(await look(later(2 * HOUR))).toMatchObject({
        started: [{ changes: 1 }],
        failures: [],
      });
      expect(await told()).toMatchObject([{ kind: 'ask', item: 'two' }]);

      await setOrigin(null);
      await store.completeWorkflowRun(await runIt(), { duration_ms: 1 });
      expect((await look(later(2 * HOUR))).started).toMatchObject([{ changes: 1 }]);
      expect(await told()).toMatchObject([{ kind: 'owner_lost', ref: lost }]);
    }
  );

  attentionRule(
    'a fire by hand that replaces a refused start settles nothing it was told of',
    async ({ addRule, look, told, refuseOne, fireByHand }) => {
      await addRule();
      await look();
      await refuseOne();
      await fireByHand();
      expect((await look(later(2 * HOUR))).started).toMatchObject([{ changes: 1 }]);
      expect(await told()).toMatchObject([{ kind: 'ask', item: 'one' }]);
    }
  );

  attentionRule(
    'a rule removed while a look at it is under way starts nothing',
    async ({ harness: { store }, addRule, rules, starts, leaveAsk }) => {
      await addRule();
      const following = await rules();
      await following.look();
      await leaveAsk('one');
      // The look stores what waits before it decides on a start: the file goes right then.
      const save = store.saveAttentionRule.bind(store);
      const saving = spyOn(store, 'saveAttentionRule').mockImplementation(async (...args) => {
        const saved = await save(...args);
        await rm(join(getTriggersPath(), 'look.json'));
        return saved;
      });
      try {
        expect(await following.look()).toEqual({ started: [], failures: [], news: [] });
        expect(saving).toHaveBeenCalledTimes(1);
      } finally {
        saving.mockRestore();
      }
      expect(await starts()).toBe(0);
    }
  );

  attentionRule(
    'a refused start that is retried is settled, though a look saw it refused',
    async ({ harness: { store }, addRule, look, starts, runIt, refuseOne, retry }) => {
      await addRule();
      await look();
      const refused = await refuseOne();
      await look();
      const retried = await retry(refused);
      expect((await look(later(2 * HOUR))).started).toEqual([]);
      await store.completeWorkflowRun(await runIt(retried), { duration_ms: 1 });
      expect((await look(later(2 * HOUR))).started).toEqual([]);
      expect(await starts()).toBe(2);
    }
  );

  attentionRule(
    'a refused start that is withdrawn is settled, though a look saw it refused',
    async ({ harness: { store }, addRule, look, starts, refuseOne }) => {
      await addRule();
      await look();
      const receiptId = await refuseOne();
      await look();
      const act = { via: 'cli', by: null, byProof: null, fromRun: null } as const;
      expect(
        await store.withdrawStartBinding({ receiptId, bindingId: 'look', from: 'refused', act })
      ).toBe(true);
      expect((await look(later(2 * HOUR))).started).toEqual([]);
      expect(await starts()).toBe(1);
    }
  );

  attentionRule(
    "another project's entry and an install-wide one start nothing and are told to nobody",
    async ({ harness: { store }, otherProject, addRule, look, told, leaveAsk }) => {
      await addRule();
      await look();
      await leaveAsk('theirs', otherProject);
      await store.recordHostDrain({ hostId: 'clock-host', failure: { cause: 'broken' } });
      await placeClockFile(process.env.ARCHON_HOME ?? '', {
        runAsUserId: 'nobody',
        name: 'broken',
        attention: {},
      });
      expect(await look()).toEqual({ started: [], failures: [], news: [] });
      expect((await store.readAttentionRule('look'))?.entries).toEqual([]);
      await leaveAsk('ours');
      await look();
      expect((await told()).map(({ item }) => item)).toEqual(['ours']);
    }
  );

  attentionRule(
    'while its latest start does not read, the rule starts nothing and says so',
    async ({ harness, addRule, look, starts, leaveAsk }) => {
      await addRule();
      await look();
      await leaveAsk('one');
      const [first] = (await look()).started;
      await harness.damageStartBinding(first?.receiptId ?? '', 'look');
      await leaveAsk('two');
      const { started, failures } = await look(later(2 * HOUR));
      expect(started).toEqual([]);
      expect(failures).toMatchObject([
        { error: expect.stringContaining(`latest start (receipt ${first?.receiptId})`) },
      ]);
      expect(await starts()).toBe(1);
    }
  );

  attentionRule(
    'a run that ends while the list is read is told of once, by the question it left',
    async ({ harness: { store }, addRule, look, told, loseOwner }) => {
      await addRule();
      await look();
      const ending = await loseOwner('one');
      // The list reads this after it judged the unfinished runs and before it reads the asks.
      const drains = store.listFailedHostDrains.bind(store);
      const reading = spyOn(store, 'listFailedHostDrains').mockImplementationOnce(async () => {
        await store.completeWorkflowRun(ending, { duration_ms: 1 }, undefined, {
          asks: [ask('What now?')],
        });
        return drains();
      });
      try {
        expect((await look()).started).toMatchObject([{ changes: 1 }]);
      } finally {
        reading.mockRestore();
      }
      expect(await told()).toMatchObject([{ kind: 'ask', item: 'one' }]);
    }
  );

  attentionRule(
    'a process that follows it looks when attention moved and when its gap ends',
    async ({ harness: { store }, addRule, rules, told, runIt, leaveAsk }) => {
      await addRule(1);
      const following = await rules(store.subscribeAttention);
      const never = new AbortController();
      /** Looks as the server and the wake do, until one starts something. */
      const nextStart = async () => {
        for (;;) {
          await following.due(never.signal);
          const { started, failures } = await following.look();
          expect(failures).toEqual([]);
          if (started.length > 0) return started;
        }
      };
      try {
        await following.due(never.signal);
        expect((await following.look()).started).toEqual([]);
        const first = nextStart();
        await leaveAsk('one');
        expect(await first).toMatchObject([{ changes: 1 }]);
        expect(await told()).toMatchObject([{ kind: 'ask', item: 'one' }]);
        // The run ends and a question opens inside the gap: nothing moves when the gap ends.
        await store.completeWorkflowRun(await runIt(), { duration_ms: 1 });
        await leaveAsk('two');
        expect(await nextStart()).toMatchObject([{ changes: 1 }]);
      } finally {
        never.abort();
        await following.stop();
      }
    }
  );
}
