import { afterEach, beforeEach, expect, test } from 'bun:test';
import { mkdtemp, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { removeTempTree } from '@archon/paths/test-utils';
import type { UserRole } from '../schemas/user';
import { capacityOperationEntries, type CapacityDeps } from './capacity-operations';
import { invokeOperation } from './operation';

let home: string;
let previousHome: string | undefined;
beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), 'archon-capacity-'));
  previousHome = process.env.ARCHON_HOME;
  process.env.ARCHON_HOME = home;
});
afterEach(async () => {
  if (previousHome === undefined) delete process.env.ARCHON_HOME;
  else process.env.ARCHON_HOME = previousHome;
  await removeTempTree(home);
});

function deps(role: UserRole | undefined, drained: string[]): CapacityDeps {
  return {
    capacity: {
      store: { listResourceSlots: async () => [] },
      drainStarts: async () => {
        drained.push('drained');
        return { hostIds: [], failures: [] };
      },
      roleOf: async () => role,
    },
  };
}

const set = (role: UserRole | undefined, drained: string[]) =>
  invokeOperation(
    capacityOperationEntries.capacitySet,
    deps(role, drained),
    { resource: 'build', limit: 2 },
    { kind: 'user', userId: 'u1' },
    'api'
  );

test('only an admin among signed-in users may set capacity; a refused set writes and drains nothing', async () => {
  const drained: string[] = [];
  expect(await set('member', drained)).toMatchObject({
    ok: false,
    refusal: { code: 'not_permitted' },
  });
  expect(await readFile(join(home, 'config.yaml'), 'utf8').catch(() => null)).toBeNull();
  expect(drained).toEqual([]);
  expect(await set('admin', drained)).toMatchObject({ ok: true, result: { limit: 2 } });
  expect(drained).toEqual(['drained']);
});
