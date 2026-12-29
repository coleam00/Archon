/** The operating guide names each kind of attention item, and only those there are. */
import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { attentionQueueItemVariants } from './attention-queue';

test('the kinds in the operating guide are the kinds the queue has', () => {
  const guide = readFileSync(
    join(import.meta.dir, '../../docs-web/src/content/docs/getting-started/operate.md'),
    'utf8'
  );
  const table = guide.split('## What an entry means')[1]?.split('\n## ')[0] ?? '';
  const kinds = [...table.matchAll(/^\| `([a-z_]+)` \|/gm)].map(([, kind = '']) => kind);
  expect(kinds.sort()).toEqual(Object.keys(attentionQueueItemVariants).sort());
});
