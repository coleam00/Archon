import { expect, test } from 'bun:test';
import { join } from 'node:path';

test('the server entry imports the env boot module first, so a source server checks its checkout before anything reads env', async () => {
  const source = await Bun.file(join(import.meta.dir, 'index.ts')).text();
  const [first] = new Bun.Transpiler({ loader: 'ts' }).scanImports(source);
  expect(first?.path).toBe('@archon/paths/strip-cwd-env-boot');
});
