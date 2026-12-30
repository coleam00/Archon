import { expect, test } from 'bun:test';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { trackTempRoots } from '@archon/paths/test-utils';
import { WORKFLOW_NOTICE_LIMITS } from '../workflow-notice';
import { readDryRunNotices, recordDryRunNotice } from './notices';

const track = trackTempRoots();

test('a dry run keeps the notices a run would record and refuses the ones it would refuse', async () => {
  const file = join(track(await mkdtemp(join(tmpdir(), 'dry-run-notices-'))), 'notices.jsonl');
  const notice = { runId: 'dry-run', node: 'say', labels: { kind: 'merged' } };
  expect(await readDryRunNotices(file)).toEqual([]);

  await expect(recordDryRunNotice(file, { ...notice, text: 'two\nlines' })).rejects.toMatchObject({
    reason: 'invalid',
    message: 'A notice is one line',
  });
  const limit = WORKFLOW_NOTICE_LIMITS.perRun;
  for (let count = 1; count <= limit; count += 1)
    expect(await recordDryRunNotice(file, { ...notice, text: ` Merged ${count} ` })).toEqual({
      runId: 'dry-run',
      count,
      limit,
    });
  await expect(recordDryRunNotice(file, { ...notice, text: 'one more' })).rejects.toMatchObject({
    reason: 'run_limit',
  });

  const kept = await readDryRunNotices(file);
  expect(kept).toHaveLength(limit);
  expect(kept[0]).toEqual({ text: 'Merged 1', labels: { kind: 'merged' }, node: 'say' });
});
