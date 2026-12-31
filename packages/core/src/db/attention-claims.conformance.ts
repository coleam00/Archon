/**
 * Conformance for claims on attention items on the SQL stores, run by the SQLite and
 * PostgreSQL integration tests: one claim per ref however claims race, a lapsed lease frees
 * the item with nothing acting, and both answer writes refuse, in their own transaction, an
 * answer from anyone but the holder.
 */
import { expect, test } from 'bun:test';
import { askItemRef } from '@archon/workflows/attention-item-refs';
import { runItemRef } from '@archon/workflows/schemas/run-item-ref';
import type { ClaimHolder } from '@archon/workflows/schemas/attention-claim';
import { isAttentionDegraded } from '@archon/workflows/schemas/attention-degraded';
import { CONFORMANCE_CODEBASE_ID } from '@archon/workflows/store-conformance';
import { ask, completeWithAsks, type Harness } from './item-asks.conformance';

const A = { declared: 'a' };
const B = { userId: 'user-b' };
const MINUTE = 60_000;
// A declared name is recorded with its proof; a signed-in user carries none.
const proofOf = (by: ClaimHolder) =>
  by !== null && 'declared' in by ? ('declared' as const) : null;
const act = (by: ClaimHolder) => ({ via: 'cli' as const, by, byProof: proofOf(by), fromRun: null });

async function openAskId(harness: Harness): Promise<string> {
  const runId = await completeWithAsks(harness, [ask('Keep the flag?')]);
  const opened = (await harness.store.listOpenItemAsks()).find(
    entry => !isAttentionDegraded(entry) && entry.runId === runId
  );
  if (opened === undefined || isAttentionDegraded(opened)) throw new Error('the ask did not open');
  return opened.id;
}

/** A run paused at a `wait: attention` with pause id `decide-1`. */
async function pausedRun(harness: Harness, deadlineAt?: string): Promise<string> {
  const run = await harness.store.createWorkflowRun({
    workflow_name: 'build',
    user_message: '',
    codebase_id: CONFORMANCE_CODEBASE_ID,
  });
  await harness.store.claimPendingWorkflowRun(run.id);
  await harness.store.pauseWorkflowRunForWait(
    run.id,
    {
      owner: 'node',
      nodeId: 'decide',
      kind: 'attention',
      form: 'select',
      options: [{ id: 'apply' }, { id: 'discard' }],
      pauseId: 'decide-1',
      waitingSince: new Date().toISOString(),
      message: 'Apply the changes?',
      ...(deadlineAt === undefined ? {} : { deadlineAt }),
    },
    { kind: 'started', stepName: 'decide' }
  );
  return run.id;
}

export function describeSqlAttentionClaimConformance(makeHarness: () => Promise<Harness>): void {
  test('racing claims on one ref leave one holder, who renews and releases; nobody else can', async () => {
    const harness = await makeHarness();
    try {
      const { store } = harness;
      const ref = 'ask:raced';
      const raced = await Promise.all([
        store.claimAttentionItem({ ref, by: A, byProof: proofOf(A), leaseMs: MINUTE }),
        store.claimAttentionItem({ ref, by: B, byProof: proofOf(B), leaseMs: MINUTE }),
      ]);
      expect(raced.map(result => result.kind).sort()).toEqual(['claimed', 'held']);
      const won = raced.find(result => result.kind === 'claimed');
      if (won === undefined) throw new Error('no claim won');
      const [holder, other] = JSON.stringify(won.claim.by) === JSON.stringify(A) ? [A, B] : [B, A];
      expect(raced.find(result => result.kind === 'held')?.claim).toEqual(won.claim);
      expect((await store.listAttentionClaims()).get(ref)).toEqual(won.claim);

      const renewed = await store.claimAttentionItem({
        ref,
        by: holder,
        byProof: proofOf(holder),
        leaseMs: 2 * MINUTE,
      });
      expect(renewed).toMatchObject({ kind: 'claimed', renewed: true });
      expect(await store.releaseAttentionClaim({ ref, by: other })).toEqual({
        kind: 'held',
        claim: renewed.claim,
      });
      expect(await store.releaseAttentionClaim({ ref, by: holder })).toEqual({ kind: 'released' });
      expect(await store.releaseAttentionClaim({ ref, by: holder })).toEqual({ kind: 'not_held' });
      expect(
        await store.claimAttentionItem({ ref, by: other, byProof: proofOf(other), leaseMs: MINUTE })
      ).toMatchObject({
        kind: 'claimed',
        renewed: false,
      });
    } finally {
      await harness.close();
    }
  });

  test('a lapsed claim holds nothing: it is not listed, and anyone takes it over', async () => {
    const harness = await makeHarness();
    try {
      const { store } = harness;
      const ref = 'ask:lapsed';
      await store.claimAttentionItem({ ref, by: A, byProof: proofOf(A), leaseMs: 0 });
      expect((await store.listAttentionClaims()).has(ref)).toBe(false);
      expect(await store.releaseAttentionClaim({ ref, by: A })).toEqual({ kind: 'not_held' });
      expect(
        await store.claimAttentionItem({ ref, by: B, byProof: proofOf(B), leaseMs: MINUTE })
      ).toMatchObject({
        kind: 'claimed',
        claim: { by: B },
        renewed: false,
      });
    } finally {
      await harness.close();
    }
  });

  test("an ask's answer or withdrawal under another's claim writes nothing; the holder's closes it", async () => {
    const harness = await makeHarness();
    try {
      const { store } = harness;
      const askId = await openAskId(harness);
      const claimed = await store.claimAttentionItem({
        ref: askItemRef(askId),
        by: A,
        byProof: proofOf(A),
        leaseMs: MINUTE,
      });
      const answer = { decision: 'keep', text: '' };
      expect(await store.answerItemAsk({ askId, answer, ...act(B) })).toEqual({
        kind: 'claim_held',
        claim: claimed.claim,
      });
      expect(await store.withdrawItemAsk({ askId, ...act(null) })).toEqual({
        kind: 'claim_held',
        claim: claimed.claim,
      });
      expect((await store.getItemAsk(askId))?.closed).toBeNull();
      const [first, second] = await Promise.all([
        store.answerItemAsk({ askId, answer, ...act(A) }),
        store.answerItemAsk({ askId, answer: { decision: 'drop', text: '' }, ...act(B) }),
      ]);
      expect(first).toMatchObject({ kind: 'closed' });
      // The holder's answer closed it first or second; the other answer never lands.
      expect(['claim_held', 'refused']).toContain(second.kind);
      expect((await store.getItemAsk(askId))?.closed).toMatchObject({
        as: 'answered',
        answer,
        act: { by: A },
      });
    } finally {
      await harness.close();
    }
  });

  test("a pause's answer under another's claim writes nothing; the holder's records it", async () => {
    const harness = await makeHarness();
    try {
      const { store } = harness;
      const runId = await pausedRun(harness);
      const claimed = await store.claimAttentionItem({
        ref: runItemRef(runId, 'decide-1'),
        by: A,
        byProof: proofOf(A),
        leaseMs: MINUTE,
      });
      const write = {
        pauseId: 'decide-1',
        answer: { decision: 'apply', text: '' },
        answeredVia: 'cli' as const,
        answeredAt: new Date().toISOString(),
      };
      expect(await store.answerAttentionWait(runId, { ...write, answeredBy: B })).toEqual({
        answered: false,
        heldBy: claimed.claim,
      });
      // A caller that names nobody is the install operator, not the holder.
      expect(await store.answerAttentionWait(runId, write)).toEqual({
        answered: false,
        heldBy: claimed.claim,
      });
      expect(await store.answerAttentionWait(runId, { ...write, answeredBy: A })).toEqual({
        answered: true,
      });
    } finally {
      await harness.close();
    }
  });

  test('a claim does not stop the clock: a claimed question still expires', async () => {
    const harness = await makeHarness();
    try {
      const { store } = harness;
      const runId = await pausedRun(harness, new Date(Date.now() - 1000).toISOString());
      await store.claimAttentionItem({
        ref: runItemRef(runId, 'decide-1'),
        by: A,
        byProof: proofOf(A),
        leaseMs: MINUTE,
      });
      expect(await store.expireAttentionWait(runId, 'decide-1', new Date())).toEqual({
        expired: true,
      });
    } finally {
      await harness.close();
    }
  });
}
