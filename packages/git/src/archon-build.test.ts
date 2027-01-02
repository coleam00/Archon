import { expect, test } from 'bun:test';
import rootPackage from '../../../package.json';
import { archonBuild } from './archon-build';
import { withoutRepositorySelectors } from './archon-commit';

test("from source, the build is the root package's version at the checkout's HEAD", async () => {
  const head = Bun.spawnSync(['git', 'rev-parse', '--short', 'HEAD'], {
    cwd: import.meta.dir,
    env: withoutRepositorySelectors(process.env),
  });
  expect(head.exitCode).toBe(0);

  const build = await archonBuild();

  expect(build.version).toBe(rootPackage.version);
  expect(build.commit?.sha).toBe(head.stdout.toString().trim());
});
