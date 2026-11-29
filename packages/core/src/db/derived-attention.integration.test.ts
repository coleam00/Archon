// @archon-test-isolated
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { projectKeyForCodebase } from '@archon/paths/archon-paths';
import { removeTempTree } from '@archon/paths/test-utils';
import { deriveAttentionItems } from '@archon/workflows/derived-attention-items';
import { createCodebase } from './codebases';
import { closeDatabase, getDatabase, resetDatabase } from './connection';
import { listDerivedAttentionFacts } from './derived-attention';
import { recordItemLink } from './item-links';
import { recordItemMerge } from './item-merges';
import { ensureItemInProject } from './items';
import { acceptStartReceipt } from './start-receipt-writes';

const originalArchonHome = process.env.ARCHON_HOME;
const originalDatabaseUrl = process.env.DATABASE_URL;
let root = '';

const act = {
  via: 'cli' as const,
  by: { userId: 'op-1' },
  fromRun: null,
};

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'archon-derived-attention-'));
  process.env.ARCHON_HOME = root;
  delete process.env.DATABASE_URL;
  await closeDatabase();
  resetDatabase();
  getDatabase();
});

afterEach(async () => {
  await closeDatabase();
  resetDatabase();
  if (originalArchonHome === undefined) delete process.env.ARCHON_HOME;
  else process.env.ARCHON_HOME = originalArchonHome;
  if (originalDatabaseUrl === undefined) delete process.env.DATABASE_URL;
  else process.env.DATABASE_URL = originalDatabaseUrl;
  if (root) await removeTempTree(root);
});

describe('listDerivedAttentionFacts', () => {
  test('includes pending and preparing held binding starts in queuedOrHeldItemIds', async () => {
    const projectDir = await mkdtemp(join(root, 'repo-'));
    const codebase = await createCodebase({
      name: 'acme/widgets',
      default_cwd: projectDir,
      kind: 'folder',
    });
    const projectKey = projectKeyForCodebase(codebase, codebase.default_cwd);
    const db = getDatabase();
    const ensure = (key: string) => ensureItemInProject(db.query.bind(db), projectKey, key);
    const parentId = await ensure('issue-10');
    const depId = await ensure('issue-10-a');
    const pendingId = await ensure('issue-10-b');
    const preparingId = await ensure('issue-10-c');
    const readyId = await ensure('issue-10-d');
    void parentId;

    for (const key of ['issue-10-a', 'issue-10-b', 'issue-10-c', 'issue-10-d']) {
      await recordItemLink({
        projectKey,
        fromKey: key,
        toKey: 'issue-10',
        kind: 'part_of',
        ...act,
      });
      if (key !== 'issue-10-a') {
        await recordItemLink({
          projectKey,
          fromKey: key,
          toKey: 'issue-10-a',
          kind: 'depends_on',
          ...act,
        });
      }
    }
    await recordItemMerge({
      projectKey,
      key: 'issue-10-a',
      change: 'pr-1',
      commit: null,
      at: '2026-11-21T00:00:00.000Z',
      via: 'cli',
      fromRun: null,
    });

    for (const [idx, key] of ['issue-10-b', 'issue-10-c'].entries()) {
      await acceptStartReceipt(
        {
          receipt: {
            id: `rcpt-${String(idx)}`,
            sourceInstanceId: 'held',
            deliveryId: null,
            contentDigest: `digest-${String(idx)}`,
            receivedAt: new Date().toISOString(),
            occurredAt: null,
            sourceActor: null,
            itemKey: key,
          },
          outcome: 'matched',
          bindings: [
            {
              bindingId: `b-${String(idx)}`,
              bindingRevision: null,
              hostId: 'host-1',
              runAsUserId: 'user-1',
              resource: 'pool',
              overlap: 'queue',
              launch: {
                cwd: projectDir,
                workflowName: 'build',
                inputs: {},
                isolation: { kind: 'in-place' },
              },
            },
          ],
        },
        async cwd => (cwd === projectDir ? projectKey : null)
      );
    }

    await db.query(
      "UPDATE remote_agent_start_receipt_bindings SET preparation_status = 'preparing' WHERE receipt_id = $1",
      ['rcpt-1']
    );

    const facts = await listDerivedAttentionFacts();
    expect(facts.queuedOrHeldItemIds).toContain(pendingId);
    expect(facts.queuedOrHeldItemIds).toContain(preparingId);
    expect(facts.queuedOrHeldItemIds).not.toContain(readyId);

    const derived = deriveAttentionItems(facts);
    expect(derived.map(item => item.item?.id)).toEqual([readyId]);
    void depId;
  });

  test('propagates unreadable holding ends as unreadableEndItemIds and degraded coverage', async () => {
    const codebase = await createCodebase({
      name: 'acme/widgets',
      default_cwd: join(root, 'repo-end'),
      kind: 'folder',
    });
    const projectKey = projectKeyForCodebase(codebase, codebase.default_cwd);
    const db = getDatabase();
    const ensure = (key: string) => ensureItemInProject(db.query.bind(db), projectKey, key);
    await ensure('issue-20');
    await ensure('issue-20-a');
    const childId = await ensure('issue-20-b');

    await recordItemLink({
      projectKey,
      fromKey: 'issue-20-a',
      toKey: 'issue-20',
      kind: 'part_of',
      ...act,
    });
    await recordItemLink({
      projectKey,
      fromKey: 'issue-20-b',
      toKey: 'issue-20',
      kind: 'part_of',
      ...act,
    });
    await recordItemLink({
      projectKey,
      fromKey: 'issue-20-b',
      toKey: 'issue-20-a',
      kind: 'depends_on',
      ...act,
    });
    await recordItemMerge({
      projectKey,
      key: 'issue-20-a',
      change: 'pr-2',
      commit: null,
      at: '2026-11-21T00:00:00.000Z',
      via: 'cli',
      fromRun: null,
    });

    await db.query(
      `INSERT INTO remote_agent_item_ends (id, item_id, reason, via)
       VALUES ($1, $2, $3, $4)`,
      ['end-bad', childId, '', 'cli']
    );

    const facts = await listDerivedAttentionFacts();
    expect(facts.holdingEndItemIds).not.toContain(childId);
    expect(facts.unreadableEndItemIds).toEqual([childId]);
    expect(facts.degraded).toEqual([
      { type: 'degraded', reason: 'end_unreadable', endId: 'end-bad' },
    ]);
    expect(deriveAttentionItems(facts)).toEqual([]);
  });
});
