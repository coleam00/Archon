import { describe, expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { publishOnce } from './publish-once';
import { trackTempRoots } from './test-utils';

const track = trackTempRoots();

describe('publishOnce', () => {
  test('the first writer wins and no temporary file is left', () => {
    const directory = track(mkdtempSync(join(tmpdir(), 'archon-publish-once-')));
    const path = join(directory, 'home', 'identity');
    expect(publishOnce(path, 'first\n')).toBe('published');
    expect(publishOnce(path, 'second\n')).toBe('exists');
    expect(readFileSync(path, 'utf8')).toBe('first\n');
    expect(readdirSync(join(directory, 'home'))).toEqual(['identity']);
  });
});
