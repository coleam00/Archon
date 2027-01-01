import { readdir, readFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { isMissingPathError } from '@archon/paths/missing-path';

/**
 * Whether git's pack table at `path` (`objects/pack/multi-pack-index`) names a pack that is not
 * beside it. Git before 2.56 then reports objects as missing that are in another pack. False
 * without a table.
 */
export async function packTableIsStale(path: string): Promise<boolean> {
  let table: Buffer;
  try {
    table = await readFile(path);
  } catch (error) {
    if (isMissingPathError(error)) return false;
    throw error;
  }
  const files = new Set(await readdir(dirname(path)));
  return packNames(table).some(name => !files.has(name.replace(/\.idx$/, '.pack')));
}

/**
 * The packs a table names, from its `PNAM` chunk. The layout is git's documented one
 * (gitformat-pack, "multi-pack-index (MIDX) files"): a 12-byte header whose byte 6 counts the
 * chunks, then 12 bytes per chunk, its id and its 8-byte offset, closed by an entry that holds
 * only the end.
 */
function packNames(table: Buffer): string[] {
  if (table.toString('latin1', 0, 4) !== 'MIDX') return [];
  for (let chunk = 0; chunk < table[6]; chunk++) {
    const at = 12 + chunk * 12;
    if (table.toString('latin1', at, at + 4) !== 'PNAM') continue;
    const [start, end] = [at + 4, at + 16].map(offset => Number(table.readBigUInt64BE(offset)));
    return table
      .toString('utf8', start, end)
      .split('\0')
      .filter(name => name !== '');
  }
  return [];
}
