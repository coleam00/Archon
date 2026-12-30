import { describe, expect, test } from 'bun:test';
import { heldByHolds } from '../resource-hold';
import type { Hold } from './hold';
import { readStartWait, START_WAIT_METADATA_KEY } from './start-wait';

describe('readStartWait', () => {
  const since = '2026-12-07T10:00:00.000Z';
  const pending = (startWait: unknown) => ({
    status: 'pending',
    metadata: { [START_WAIT_METADATA_KEY]: startWait },
  });

  test('reads what a pending start waits for, and a field a newer writer added does not hide it', () => {
    expect(readStartWait(pending({ kind: 'checkout', heldBy: 'run-1', since, extra: 1 }))).toEqual({
      kind: 'checkout',
      heldBy: 'run-1',
      since,
    });
  });

  test('a run that is no longer pending, and a kind this build does not know, wait for nothing', () => {
    expect(
      readStartWait({ ...pending({ kind: 'resource', since }), status: 'cancelled' })
    ).toBeUndefined();
    expect(readStartWait(pending({ kind: 'future_kind', since }))).toBeUndefined();
  });
});

describe('the wait a hold records on a pending run', () => {
  const since = '2026-12-07T10:00:00.000Z';
  const hold = (target: Hold['target']): Hold => ({
    id: target.scope === 'install' ? 'install' : 'h1',
    target,
    setBy: 'operator',
    setAt: since,
    reason: null,
    setId: target.scope === 'install' ? 'set-1' : 'h1',
    until: null,
  });
  const install = hold({ scope: 'install' });
  const project = hold({ scope: 'project', projectKey: 'acme/web', project: null });

  test('a start only the install hold keeps records the kind every binary since that hold reads', () => {
    expect(heldByHolds([install]).wait.kind).toBe('install_hold');
    expect(heldByHolds([project]).wait.kind).toBe('hold');
    expect(heldByHolds([install, project]).wait.kind).toBe('hold');
  });

  test('a row an older binary stored before the upgrade still reads as waiting for the install hold', () => {
    const stored = {
      status: 'pending',
      metadata: { [START_WAIT_METADATA_KEY]: { kind: 'install_hold', since } },
    };
    expect(readStartWait(stored)).toEqual({ kind: 'install_hold', since });
  });
});
