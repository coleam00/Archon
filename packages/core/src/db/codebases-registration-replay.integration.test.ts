// @archon-test-isolated
/**
 * Registration and checkout cleanup act on the disk inside a transaction. These cases force
 * what a real database cannot be made to do on demand: a body that runs twice, and a commit
 * that fails after the body ran.
 */
import { expect, mock, spyOn, test } from 'bun:test';
import { mkdir, mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { trackTempRoots } from '@archon/paths/test-utils';
import { removeCheckoutUnlessRegistered } from '../services/project-registration-identity';
import type { RemoteIdentityReader } from '../services/registration-remote';
import { useScratchHomeDatabase } from '../test/scratch-home-database';
import { createCodebase, withRegistrationLock } from './codebases';
import { getDatabase } from './connection';

useScratchHomeDatabase();
const trackTempRoot = trackTempRoots();

const commitFailure = new Error('commit failed');

/**
 * Run `work` while its first transaction rolls back after the body ran. `replay` then runs the
 * body again, as PostgreSQL does after a deadlock or serialization failure; `failed commit`
 * rejects with `commitFailure`.
 */
async function withRollback<T>(
  then: 'replay' | 'failed commit',
  work: () => Promise<T>
): Promise<T> {
  const db = getDatabase();
  const transact = db.withTransaction.bind(db);
  const spy = spyOn(db, 'withTransaction').mockImplementationOnce(async (body, options) => {
    try {
      return await transact(async query => {
        await body(query);
        throw commitFailure;
      }, options);
    } catch (error) {
      if (then === 'failed commit' || error !== commitFailure) throw error;
      return transact(body, options);
    }
  });
  try {
    return await work();
  } finally {
    spy.mockRestore();
  }
}

/** A checkout in a parent folder that holds nothing else. */
async function makeCheckout(): Promise<{ parent: string; checkout: string }> {
  const parent = trackTempRoot(await mkdtemp(join(tmpdir(), 'archon-checkout-cleanup-')));
  const checkout = join(parent, 'checkout');
  await mkdir(checkout);
  return { parent, checkout };
}

test('a replayed registration transaction reads each identity once and places the checkout once', async () => {
  const registered = ['one', 'two', 'three'];
  for (const name of registered) {
    await getDatabase().query(
      'INSERT INTO remote_agent_codebases (name, repository_url, default_cwd) VALUES ($1, $2, $3)',
      [`owner/${name}`, `https://example.com/owner/${name}.git`, `/checkouts/${name}`]
    );
  }

  const reads: string[] = [];
  const readIdentity: RemoteIdentityReader = async project => {
    reads.push(project.name);
    return `example.com/${project.name}`;
  };
  const place = mock(async () => undefined);
  const created = await withRollback('replay', () =>
    createCodebase(
      {
        name: 'owner/new',
        repository_url: 'https://example.com/owner/new.git',
        default_cwd: '/checkouts/new',
      },
      { readIdentity, place }
    )
  );

  expect(created.name).toBe('owner/new');
  expect(reads.sort()).toEqual(registered.map(name => `owner/${name}`).sort());
  expect(place).toHaveBeenCalledTimes(1);
});

for (const then of ['replay', 'failed commit'] as const) {
  for (const state of ['unregistered', 'registered'] as const) {
    const outcome = state === 'registered' ? 'keeps' : 'removes once';
    test(`checkout cleanup ${outcome} a checkout that is ${state}, on a ${then}`, async () => {
      const { parent, checkout } = await makeCheckout();
      if (state === 'registered')
        await createCodebase({ name: 'owner', kind: 'folder', default_cwd: checkout });
      const remove = mock((detached: string) => rm(detached, { recursive: true }));

      const failure = await withRollback(then, () =>
        removeCheckoutUnlessRegistered({ withRegistrationLock }, checkout, remove)
      ).then(
        () => undefined,
        (error: unknown) => error
      );

      expect(failure).toBe(then === 'failed commit' ? commitFailure : undefined);
      expect(remove).toHaveBeenCalledTimes(state === 'registered' ? 0 : 1);
      expect(await readdir(parent)).toEqual(state === 'registered' ? ['checkout'] : []);
    });
  }
}

test('checkout cleanup keeps the transaction error when removing the detached checkout fails', async () => {
  const { checkout } = await makeCheckout();
  const removeFailure = new Error('rm failed');

  const failure = await withRollback('failed commit', () =>
    removeCheckoutUnlessRegistered({ withRegistrationLock }, checkout, async () => {
      throw removeFailure;
    })
  ).catch((error: unknown) => error);

  expect(failure).toBeInstanceOf(AggregateError);
  expect((failure as AggregateError).errors).toEqual([commitFailure, removeFailure]);
  expect((failure as AggregateError).cause).toBe(commitFailure);
});
