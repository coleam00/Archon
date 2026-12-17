/**
 * The claim operations' conformance fixtures: two operators share the queue through every
 * surface (core, the CLI, HTTP and chat), from `runOperatorConformance`. Where the operator can
 * name itself the two are named operators; elsewhere one is the install operator and the other
 * a signed-in admin. Each case runs on an ask a completed run left and on a paused run's wait.
 */
import { describe, expect, test } from 'bun:test';
import { askIdOfRef, askItemRef } from '@archon/workflows/attention-item-refs';
import { readAttentionQueueItem } from '@archon/workflows/attention-queue';
import { isAttentionDegraded } from '@archon/workflows/schemas/attention-degraded';
import type { AttentionClaim, ClaimHolder } from '@archon/workflows/schemas/attention-claim';
import type { ItemAsk } from '@archon/workflows/schemas/item-ask';
import { answerAttentionItem, claimAttentionItem } from './attention-items';
import type { ConformanceHost, SurfaceOutcome } from './operation.conformance';
import { installOperatorId } from './operator-identity';
import type { RunActor } from './run-authorization';

const ASK: ItemAsk = {
  question: 'Merge the branch?',
  context: 'Two operators read the same queue.',
  options: [
    { id: 'keep', does: 'Merge it.', cost: 'None.' },
    { id: 'drop', does: 'Close it.', cost: 'The work is lost.' },
  ],
  recommendation: { option: 'keep', why: 'It is green.' },
  artifacts: [],
};

/** One operator on the surface: how it calls, who it is to core, and who it claims as. */
interface Operator {
  call: (name: string, input: Record<string, unknown>) => Promise<SurfaceOutcome>;
  actor: RunActor;
  by: ClaimHolder;
}

/** An open question: its ref, the option it takes, and who answered it, once it is answered. */
interface Question {
  ref: string;
  choose: string;
  answeredBy: () => Promise<ClaimHolder | undefined>;
}

/** Two operators the surface can tell apart, or undefined on a surface that has none. */
async function twoOperators(host: ConformanceHost): Promise<[Operator, Operator]> {
  if (host.namesOperator)
    return (['a', 'b'] as const).map(name => ({
      call: (op: string, input: Record<string, unknown>) =>
        host.callNamed(name, op as never, input),
      actor: { kind: 'operator', declared: name } as const,
      by: { declared: name },
    })) as [Operator, Operator];
  const { signedIn } = await import('./operator-permissions.conformance');
  const identity = await signedIn(host, 'admin');
  const user = await host.users.findUserByPlatformIdentity('web', identity);
  if (user === null) throw new Error('the admin was not created');
  return [
    {
      call: (op, input) => host.call(op as never, input),
      actor: { kind: 'operator' },
      // The unnamed operator holds as the install operator (`itemActor`).
      by: { declared: installOperatorId(process.env) ?? 'operator' },
    },
    {
      call: (op, input) => host.callAs(identity, op as never, input),
      actor: { kind: 'user', userId: user.id },
      by: { userId: user.id },
    },
  ];
}

/** A run on item `itemKey` that completes leaving one ask, and the ask's ref. */
async function openAskOn(host: ConformanceHost, itemKey: string): Promise<string> {
  const run = await host.store.createWorkflowRun({
    workflow_name: 'plan',
    user_message: '',
    codebase_id: host.codebaseId,
    item_key: itemKey,
  });
  await host.store.claimPendingWorkflowRun(run.id);
  await host.store.completeWorkflowRun(run.id, { duration_ms: 1 }, undefined, { asks: [ASK] });
  const ask = (await host.store.listOpenItemAsks()).find(
    entry => !isAttentionDegraded(entry) && entry.runId === run.id
  );
  if (ask === undefined || isAttentionDegraded(ask)) throw new Error('the ask did not open');
  return askItemRef(ask.id);
}

/**
 * The lease's default and cap, which every surface takes from the one input schema, so one
 * surface proves them.
 */
export function attentionClaimLeaseConformance(host: ConformanceHost): void {
  test('a claim holds 15 minutes by default, and a lease over 120 minutes is refused', async () => {
    const ref = await openAskOn(host, 'claim-lease');
    const before = Date.now();
    const outcome = await host.call('attentionClaim', { ref });
    if (!outcome.ok) throw new Error(`refused: ${JSON.stringify(outcome.refusal)}`);
    const { leaseEnds } = (outcome.result as { claim: AttentionClaim }).claim;
    const minutes = (Date.parse(leaseEnds) - before) / 60_000;
    expect(minutes).toBeGreaterThan(14.9);
    expect(minutes).toBeLessThan(15.1);
    expect(await host.call('attentionClaim', { ref, minutes: 121 })).toMatchObject({
      ok: false,
      refusal: { code: 'input_invalid' },
    });
  });
}

export function attentionClaimConformance(host: ConformanceHost): void {
  // Every surface tells two operators apart one way or the other.
  if (!host.namesOperator && !host.signsIn) return;
  describe('attention claims', () => {
    let items = 0;
    async function runningRun(workflow: string): Promise<string> {
      items += 1;
      const run = await host.store.createWorkflowRun({
        workflow_name: workflow,
        user_message: '',
        codebase_id: host.codebaseId,
        item_key: `claim-${String(items)}`,
      });
      await host.store.claimPendingWorkflowRun(run.id);
      return run.id;
    }

    async function openAsk(): Promise<Question> {
      items += 1;
      const ref = await openAskOn(host, `claim-${String(items)}`);
      return {
        ref,
        choose: 'keep',
        answeredBy: async () => {
          const closed = (await host.store.getItemAsk(askIdOfRef(ref) ?? ''))?.closed;
          return closed?.as === 'answered' ? closed.act.by : undefined;
        },
      };
    }

    async function pausedWait(): Promise<Question> {
      const runId = await runningRun('build');
      await host.store.pauseWorkflowRunForWait(
        runId,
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
      const item = await readAttentionQueueItem(host.deps.queue, runId);
      if (item === null || item === undefined) throw new Error('the wait is not in the queue');
      return {
        ref: item.ref,
        choose: 'apply',
        // The event, not the run: a continuation host may already have moved the run on.
        answeredBy: async () => {
          const events = await host.store.listWorkflowEvents(runId);
          const answered = events.find(event => event.event_type === 'wait_answered');
          if (answered === undefined) return undefined;
          return ((answered.data as { by?: ClaimHolder }).by ?? null) as ClaimHolder;
        },
      };
    }

    const claimed = (outcome: SurfaceOutcome): AttentionClaim => {
      if (!outcome.ok) throw new Error(`refused: ${JSON.stringify(outcome.refusal)}`);
      return (outcome.result as { claim: AttentionClaim }).claim;
    };
    const held = (claim: AttentionClaim): SurfaceOutcome => ({
      ok: false,
      refusal: { code: 'claim_held', message: expect.any(String), claim } as never,
    });
    /** Lapse `holder`'s claim at once, as the end of its lease would. */
    const lapse = async (ref: string, holder: Operator) =>
      host.store.claimAttentionItem({
        ref,
        by: holder.by,
        // Keep the proof the surface recorded for the holder: a token or a declared name.
        byProof: (await host.store.listAttentionClaims()).get(ref)?.byProof ?? null,
        leaseMs: 0,
      });

    for (const [what, open] of [
      ['an ask', openAsk],
      ['a paused wait', pausedWait],
    ] as const) {
      describe(what, () => {
        test('the holder and lease end show to the other operator, whose answer is refused; the holder answers', async () => {
          const [a, b] = await twoOperators(host);
          const question = await open();
          const outcome = await a.call('attentionClaim', { ref: question.ref });
          expect(outcome).toEqual({
            ok: true,
            result: {
              ref: question.ref,
              action: 'claim',
              // `a` is always an operator; its proof depends on the surface (token or declared).
              claim: { by: a.by, byProof: expect.any(String), leaseEnds: expect.any(String) },
              renewed: false,
            },
          });
          const claim = claimed(outcome);
          // Anyone reads an item, so a read names no operator.
          expect(await host.call('attentionGet', { ref: question.ref })).toEqual({
            ok: true,
            result: { item: expect.objectContaining({ ref: question.ref, claim }) },
          });
          const batch = await host.call('attentionFeed', {});
          expect(batch).toMatchObject({ ok: true });
          const fed = batch.ok
            ? (batch.result as { items: { ref: string; claim?: AttentionClaim }[] }).items
            : [];
          expect(fed.find(item => item.ref === question.ref)?.claim).toEqual(claim);
          expect(
            await b.call('attentionAnswer', { ref: question.ref, choose: [question.choose] })
          ).toEqual(held(claim));
          expect(await question.answeredBy()).toBeUndefined();
          expect(
            await a.call('attentionAnswer', { ref: question.ref, choose: [question.choose] })
          ).toMatchObject({ ok: true });
          expect(await question.answeredBy()).toEqual(a.by);
        });

        test('once the lease ends the other operator claims and answers without a release', async () => {
          const [a, b] = await twoOperators(host);
          const question = await open();
          claimed(await a.call('attentionClaim', { ref: question.ref }));
          await lapse(question.ref, a);
          expect(await b.call('attentionClaim', { ref: question.ref })).toMatchObject({
            ok: true,
            result: { claim: { by: b.by }, renewed: false },
          });
          expect(
            await b.call('attentionAnswer', { ref: question.ref, choose: [question.choose] })
          ).toMatchObject({ ok: true });
          expect(await question.answeredBy()).toEqual(b.by);
        });

        test('an operator whose lease ended and was taken is refused, naming the new holder', async () => {
          const [a, b] = await twoOperators(host);
          const question = await open();
          claimed(await a.call('attentionClaim', { ref: question.ref }));
          await lapse(question.ref, a);
          const claim = claimed(await b.call('attentionClaim', { ref: question.ref }));
          expect(claim.by).toEqual(b.by);
          expect(
            await a.call('attentionAnswer', { ref: question.ref, choose: [question.choose] })
          ).toEqual(held(claim));
        });

        test('a release frees the item at once; only the holder can release it', async () => {
          const [a, b] = await twoOperators(host);
          const question = await open();
          const claim = claimed(await a.call('attentionClaim', { ref: question.ref }));
          expect(await b.call('attentionRelease', { ref: question.ref })).toEqual(held(claim));
          expect(await a.call('attentionRelease', { ref: question.ref })).toEqual({
            ok: true,
            result: { ref: question.ref, action: 'release', unchanged: false },
          });
          expect(await a.call('attentionRelease', { ref: question.ref })).toMatchObject({
            ok: true,
            result: { unchanged: true },
          });
          expect(await b.call('attentionClaim', { ref: question.ref })).toMatchObject({
            ok: true,
            result: { claim: { by: b.by } },
          });
        });

        test('the holder claiming again renews the lease from now', async () => {
          const [a] = await twoOperators(host);
          const question = await open();
          const first = claimed(await a.call('attentionClaim', { ref: question.ref, minutes: 1 }));
          const again = await a.call('attentionClaim', { ref: question.ref, minutes: 30 });
          expect(again).toMatchObject({ ok: true, result: { renewed: true } });
          expect(Date.parse(claimed(again).leaseEnds)).toBeGreaterThan(Date.parse(first.leaseEnds));
        });

        // A surface carries one call at a time (the CLI's runs in this process), so the race
        // goes through the operations' own implementation, as each surface reaches it.
        test('of racing claims one holds, and of racing answers only the holder is recorded', async () => {
          const [a, b] = await twoOperators(host);
          const question = await open();
          const claims = await Promise.all(
            [a, b].map(operator =>
              claimAttentionItem(host.deps, question.ref, operator.actor, 60_000)
            )
          );
          expect(claims.filter(result => result.kind === 'claimed')).toHaveLength(1);
          const winner = claims[0]?.kind === 'claimed' ? a : b;
          const answers = await Promise.all(
            [a, b].map(operator =>
              answerAttentionItem(
                host.deps,
                question.ref,
                { choose: [question.choose] },
                operator.actor,
                'cli'
              )
            )
          );
          const recorded = answers.filter(
            result => result.kind === 'answered' || result.kind === 'ask_answered'
          );
          expect(recorded).toHaveLength(1);
          expect(await question.answeredBy()).toEqual(winner.by);
        });
      });
    }

    test('a claim and its release each come back as a change on the feed', async () => {
      const [a] = await twoOperators(host);
      const question = await openAsk();
      const cursorOf = (outcome: SurfaceOutcome): string => {
        if (!outcome.ok) throw new Error(`refused: ${JSON.stringify(outcome.refusal)}`);
        return (outcome.result as { cursor: string }).cursor;
      };
      const changed = async (after: string) => {
        const outcome = await host.call('attentionFeed', { after, timeout: 0 });
        expect(outcome).toMatchObject({ ok: true, result: { outcome: 'changed' } });
        return outcome;
      };
      const before = cursorOf(await host.call('attentionFeed', {}));
      const claim = claimed(await a.call('attentionClaim', { ref: question.ref }));
      const afterClaim = await changed(before);
      expect(afterClaim).toMatchObject({
        result: { items: expect.arrayContaining([expect.objectContaining({ claim })]) },
      });
      await a.call('attentionRelease', { ref: question.ref });
      const afterRelease = await changed(cursorOf(afterClaim));
      const released = afterRelease.ok
        ? (afterRelease.result as { items: { ref: string; claim?: unknown }[] }).items
        : [];
      expect(released.find(item => item.ref === question.ref)).toBeDefined();
      expect(released.find(item => item.ref === question.ref)?.claim).toBeUndefined();
    });
  });
}
