/**
 * Who a hold records as its setter, and what a write that removed holds says it left. The
 * conformance suite proves the operations on every surface as the operator; these need a
 * caller who is someone else, and the before and after reads of waiting starts, so they run
 * on fakes.
 */
import { describe, expect, test } from 'bun:test';
import type { HeldStart, Hold } from '@archon/workflows/schemas/hold';
import { holdOperationEntries, openedBy, type HoldDeps } from './hold-operations';
import { invokeOperation, type PermissionDeps } from './operation';
import type { RunActor } from './run-authorization';

const NOW = '2026-12-11T00:00:00.000Z';

function hold(id: string): Hold {
  return {
    id,
    target: { scope: 'install' },
    setBy: 'operator',
    setAt: NOW,
    reason: null,
    setId: id,
    until: null,
  };
}

function start(receiptId: string, hostId: string, holds: Hold[]): HeldStart {
  return {
    kind: 'trigger',
    startId: `start-of-${receiptId}`,
    codebaseId: null,
    receiptId,
    bindingId: 'b',
    hostId,
    workflow: 'w',
    cwd: null,
    itemKey: null,
    receivedAt: NOW,
    problem: null,
    retry: null,
    holds,
  };
}

describe('openedBy', () => {
  test('names the starts a removed hold left held by another, and the hosts with a start no hold keeps', () => {
    const [install, project] = [hold('install'), hold('project')];
    const before = [
      start('both', 'h1', [install, project]),
      start('install-only', 'h2', [install]),
      start('project-only', 'h3', [project]),
      start('free', 'h4', []),
    ];
    const after = [
      start('both', 'h1', [project]),
      start('install-only', 'h2', []),
      start('project-only', 'h3', [project]),
      start('free', 'h4', []),
    ];
    expect(openedBy(before, after)).toEqual({
      stillHeld: [start('both', 'h1', [project])],
      waitingHosts: ['h2', 'h4'],
    });
  });
});

const notRead = async (): Promise<never> => {
  throw new Error('not called');
};

describe('who a hold records as its setter', () => {
  const set = holdOperationEntries.holdSet;

  function deps(): HoldDeps & PermissionDeps & { written: string[] } {
    const written: string[] = [];
    return {
      written,
      userOf: async () => ({ role: 'admin', display_name: null, email: null }),
      holds: {
        readPullRequest: notRead,
        codebases: { listCodebaseClaims: async () => [] },
        store: {
          setHold: async ({ setBy }) => {
            written.push(setBy);
            return { hold: { ...hold('install'), setBy }, alreadySet: false, setId: 'set' };
          },
          setCondition: async () => {
            throw new Error('not called');
          },
          allowHold: async () => ({ allows: [], alreadySet: true }),
          withdrawHold: async () => ({ withdrawn: null }),
          listHolds: async () => ({ holds: [], allows: [] }),
          listHeldStarts: async () => [],
        },
      },
      drainQueuedStarts: async () => ({
        hostIds: [],
        refusedStarts: [],
        retryingStarts: [],
        failures: [],
      }),
    };
  }

  const as = (actor: RunActor) => {
    const fake = deps();
    return {
      fake,
      outcome: invokeOperation(set, fake, { install: true }, actor, 'api'),
    };
  };

  test('an admin sets it, recorded by their user id', async () => {
    const { fake, outcome } = as({ kind: 'user', userId: 'u1' });
    expect(await outcome).toMatchObject({ ok: true, result: { hold: { setBy: 'u1' } } });
    expect(fake.written).toEqual(['u1']);
  });

  test('the operator is recorded by the name it declared, else by its surface', async () => {
    const declared = as({ kind: 'operator', declared: 'factory operator' });
    expect(await declared.outcome).toMatchObject({ ok: true });
    expect(declared.fake.written).toEqual(['factory operator']);
    const plain = as({ kind: 'operator' });
    expect(await plain.outcome).toMatchObject({ ok: true });
    expect(plain.fake.written).toEqual(['api']);
  });
});

describe('a withdrawal drains the queued starts after the write', () => {
  const withdraw = holdOperationEntries.holdWithdraw;
  const install = hold('install');

  function deps(withdrawn: boolean): HoldDeps & PermissionDeps & { calls: string[] } {
    const calls: string[] = [];
    return {
      calls,
      userOf: async () => null,
      holds: {
        readPullRequest: notRead,
        codebases: { listCodebaseClaims: async () => [] },
        store: {
          setHold: async () => {
            throw new Error('not called');
          },
          setCondition: async () => {
            throw new Error('not called');
          },
          allowHold: async () => ({ allows: [], alreadySet: true }),
          withdrawHold: async () => {
            calls.push('withdraw');
            return withdrawn
              ? { withdrawn: 'hold', hold: install, allows: [] }
              : { withdrawn: null };
          },
          listHolds: async () => ({ holds: [], allows: [] }),
          // Unheld starts on three hosts; the drain covers h1 and h2 but not h3.
          listHeldStarts: async () => ['h1', 'h2', 'h3'].map(hostId => start(hostId, hostId, [])),
        },
      },
      drainQueuedStarts: async () => {
        calls.push('drain');
        return {
          hostIds: ['h1'],
          refusedStarts: [],
          retryingStarts: [],
          failures: [{ hostId: 'h2', error: 'the queue did not read' }],
        };
      },
    };
  }

  test('and reports the hosts it drained, the drains that failed and the hosts it did not cover; the withdrawal stands', async () => {
    const fake = deps(true);
    expect(
      await invokeOperation(withdraw, fake, { install: true }, { kind: 'operator' }, 'cli')
    ).toEqual({
      ok: true,
      result: {
        withdrawn: 'hold',
        hold: install,
        setByOther: true,
        allows: [],
        stillHeld: [],
        waitingHosts: ['h1', 'h2', 'h3'],
        drainedHosts: ['h1'],
        refusedStarts: [],
        retryingStarts: [],
        failures: [{ hostId: 'h2', error: 'the queue did not read' }],
        undrainedHosts: ['h3'],
      },
    });
    expect(fake.calls).toEqual(['withdraw', 'drain']);
  });

  test('a refused withdrawal drains nothing', async () => {
    const fake = deps(false);
    expect(
      await invokeOperation(withdraw, fake, { install: true }, { kind: 'operator' }, 'cli')
    ).toMatchObject({
      ok: false,
      refusal: { code: 'nothing_to_withdraw' },
    });
    expect(fake.calls).toEqual(['withdraw']);
  });

  test('says when the hold it withdrew was set under another name than the caller records', async () => {
    const by = async (actor: RunActor) => {
      const outcome = await invokeOperation(withdraw, deps(true), { install: true }, actor, 'mcp');
      if (!outcome.ok || outcome.result.withdrawn !== 'hold') throw new Error('not withdrawn');
      return outcome.result.setByOther;
    };
    // The hold was set as `operator`.
    expect(await by({ kind: 'operator', declared: 'operator' })).toBe(false);
    expect(await by({ kind: 'operator', declared: 'another agent' })).toBe(true);
  });
});
