/**
 * Who may write a hold, and what a write that removed holds says it left. The conformance
 * suite proves the operations on every surface as the operator; these need a caller who is
 * someone else, and the before and after reads of waiting starts, so they run on fakes.
 */
import { describe, expect, test } from 'bun:test';
import type { HeldStart, Hold } from '@archon/workflows/schemas/hold';
import { holdOperationEntries, openedBy, type HoldDeps } from './hold-operations';
import { invokeOperation } from './operation';
import { UserLookupFailedError, type RunActor } from './run-authorization';

const NOW = '2026-12-11T00:00:00.000Z';

function hold(id: string): Hold {
  return { id, target: { scope: 'install' }, setBy: 'operator', setAt: NOW, reason: null };
}

function start(receiptId: string, hostId: string, holds: Hold[]): HeldStart {
  return {
    kind: 'trigger',
    receiptId,
    bindingId: 'b',
    hostId,
    workflow: 'w',
    cwd: null,
    itemKey: null,
    receivedAt: NOW,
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

describe('who may write a hold', () => {
  const set = holdOperationEntries['hold-set'];

  function deps(role: 'admin' | 'member'): HoldDeps & { written: string[] } {
    const written: string[] = [];
    return {
      written,
      holds: {
        codebases: { listCodebases: async () => [] },
        roleOf: async () => role,
        store: {
          setHold: async ({ setBy }) => {
            written.push(setBy);
            return { hold: { ...hold('install'), setBy }, alreadySet: false, setId: 'set' };
          },
          allowHold: async () => ({ allows: [], alreadySet: true }),
          liftHold: async () => ({ lifted: null }),
          listHolds: async () => ({ holds: [], allows: [] }),
          listHeldStarts: async () => [],
        },
      },
      drainQueuedStarts: async () => ({ hostIds: [], failures: [] }),
    };
  }

  const as = (actor: RunActor, role: 'admin' | 'member' = 'member') => {
    const fake = deps(role);
    return {
      fake,
      outcome: invokeOperation(set, fake, {}, actor, 'api'),
    };
  };

  test('a user who is not an admin is refused, and nothing is written', async () => {
    const { fake, outcome } = as({ kind: 'user', userId: 'u1' });
    expect(await outcome).toMatchObject({ ok: false, refusal: { code: 'not_permitted' } });
    expect(fake.written).toEqual([]);
  });

  test('an unidentified caller is refused', async () => {
    expect(await as({ kind: 'unidentified' }).outcome).toMatchObject({
      ok: false,
      refusal: { code: 'not_permitted' },
    });
  });

  test('an admin sets it, recorded by their user id', async () => {
    const { fake, outcome } = as({ kind: 'user', userId: 'u1' }, 'admin');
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

  test('a caller who cannot be looked up is a failure, not a refusal', async () => {
    await expect(
      as({ kind: 'unresolved', error: new Error('database down') }).outcome
    ).rejects.toBeInstanceOf(UserLookupFailedError);
  });
});

describe('a lift drains the queued starts after the write', () => {
  const lift = holdOperationEntries['hold-lift'];
  const install = hold('install');

  function deps(lifted: boolean): HoldDeps & { calls: string[] } {
    const calls: string[] = [];
    return {
      calls,
      holds: {
        codebases: { listCodebases: async () => [] },
        roleOf: async () => undefined,
        store: {
          setHold: async () => {
            throw new Error('not called');
          },
          allowHold: async () => ({ allows: [], alreadySet: true }),
          liftHold: async () => {
            calls.push('lift');
            return lifted ? { lifted: 'hold', hold: install, allows: [] } : { lifted: null };
          },
          listHolds: async () => ({ holds: [], allows: [] }),
          listHeldStarts: async () => [],
        },
      },
      drainQueuedStarts: async () => {
        calls.push('drain');
        return { hostIds: ['h1'], failures: [{ hostId: 'h2', error: 'the queue did not read' }] };
      },
    };
  }

  test('and reports the hosts it drained and the drains that failed; the lift stands', async () => {
    const fake = deps(true);
    expect(await invokeOperation(lift, fake, {}, { kind: 'operator' }, 'cli')).toEqual({
      ok: true,
      result: {
        lifted: 'hold',
        hold: install,
        allows: [],
        stillHeld: [],
        waitingHosts: [],
        drainedHosts: ['h1'],
        failures: [{ hostId: 'h2', error: 'the queue did not read' }],
      },
    });
    expect(fake.calls).toEqual(['lift', 'drain']);
  });

  test('a refused lift drains nothing', async () => {
    const fake = deps(false);
    expect(await invokeOperation(lift, fake, {}, { kind: 'operator' }, 'cli')).toMatchObject({
      ok: false,
      refusal: { code: 'nothing_to_lift' },
    });
    expect(fake.calls).toEqual(['lift']);
  });
});
