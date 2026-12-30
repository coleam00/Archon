/**
 * Where dry-run fixtures are found: the `fixtures/` folders of each workflow scope, and what
 * each holds. `fixture-runner.ts` selects from these and runs them.
 */
import { readdir, realpath, stat } from 'node:fs/promises';
import { dirname, join, relative, sep } from 'node:path';
import { createLogger } from '@archon/paths';
import { readBundleIndex } from './defaults/bundle-inventory';
import { FIXTURE_SUFFIX, FIXTURES_DIR } from './fixture-layout';
import { parseYaml } from './loader';
import { listTree } from './workflow-source/tree';

/** Lazy-initialized logger (deferred so test mocks can intercept createLogger) */
let cachedLog: ReturnType<typeof createLogger> | undefined;
function getLog(): ReturnType<typeof createLogger> {
  cachedLog ??= createLogger('workflow.fixture-runner');
  return cachedLog;
}

export async function exists(path: string): Promise<boolean> {
  try {
    await stat(path);
    return true;
  } catch {
    return false;
  }
}

export interface DiscoveredFixture {
  /** Display path relative to its discovery scope root, e.g. `sdlc-reference/land/fixtures/waiting.stubs.yaml`. */
  readonly label: string;
  /** Directory segments between the scope root and `fixtures/`, e.g. `['sdlc-reference', 'land']`. */
  readonly dirs: readonly string[];
  /** As walked below the scope root, so through any link a pack is reached by. */
  readonly path: string;
  /** The same file with the links in its folder's path resolved. */
  readonly realPath: string;
  readonly workflowNames: readonly string[];
  /** Its name is not a fixture's, so nothing runs it; the report names it. */
  readonly ignored: boolean;
}

/**
 * Collect every `*.yaml` sibling of a `fixtures/` dir and read its declared workflow
 * names. Sorted: these names reach the operator in a no-matching-workflow failure.
 */
async function workflowNamesBeside(fixturesDir: string): Promise<string[]> {
  const parent = join(fixturesDir, '..');
  const names: string[] = [];
  for (const entry of await readdir(parent)) {
    if (!entry.endsWith('.yaml') && !entry.endsWith('.yml')) continue;
    try {
      const doc = parseYaml(await Bun.file(join(parent, entry)).text());
      if (
        doc !== null &&
        typeof doc === 'object' &&
        typeof (doc as { name?: unknown }).name === 'string'
      ) {
        names.push((doc as { name: string }).name);
      }
    } catch (error) {
      getLog().debug(
        { file: entry, error: (error as Error).message },
        'fixture_runner.sibling_workflow_read_failed'
      );
    }
  }
  // Sorted, not merely deduped: two sibling workflow YAMLs beside one fixtures/ dir
  // would otherwise yield names in filesystem order, and these reach the operator in
  // a no-matching-workflow failure. Covered by the two-sibling test.
  return [...new Set(names)].sort();
}

/**
 * Every entry directly inside one `fixtures/` directory, dotfiles aside: the fixtures, and
 * what is ignored because its name is not a fixture's. A subfolder is one ignored entry,
 * since nothing below it is read.
 */
async function fixturesInDir(
  scopeRoot: string,
  workflowDir: string,
  fixturesDir: string
): Promise<DiscoveredFixture[]> {
  const dirs = relative(scopeRoot, workflowDir)
    .split(sep)
    .filter(segment => segment.length > 0);
  const workflowNames = await workflowNamesBeside(fixturesDir);
  // No catch: the walk already saw this directory, so a read failure here is a real
  // fault (EACCES/EIO), not an absence. Swallowing it would let `workflow test` exit 0
  // having silently skipped a directory instead of certifying it.
  const entries = await readdir(fixturesDir, { withFileTypes: true });
  const realDir = await realpath(fixturesDir);
  return entries
    .filter(entry => !entry.name.startsWith('.') || entry.name.endsWith(FIXTURE_SUFFIX))
    .map(entry => {
      const ignored = !entry.name.endsWith(FIXTURE_SUFFIX);
      const name = ignored && entry.isDirectory() ? `${entry.name}/` : entry.name;
      return {
        label: [...dirs, FIXTURES_DIR, name].join('/'),
        dirs,
        path: join(fixturesDir, entry.name),
        realPath: join(realDir, entry.name),
        workflowNames,
        ignored,
      };
    });
}

/**
 * The entries of every `fixtures/` folder below `start`, a directory in `scopeRoot`, on the
 * walk that captures the same scopes, so a linked pack's fixtures are found where its
 * workflows load. A folder inside a `fixtures/` directory is not walked into.
 */
async function fixturesBelow(scopeRoot: string, start: string): Promise<DiscoveredFixture[]> {
  if (!(await exists(start))) return [];
  const { dirs } = await listTree(start);
  const found: DiscoveredFixture[] = [];
  for (const dir of dirs) {
    const segments = dir.split(sep);
    if (segments.indexOf(FIXTURES_DIR) !== segments.length - 1) continue;
    const fixturesDir = join(start, dir);
    found.push(...(await fixturesInDir(scopeRoot, dirname(fixturesDir), fixturesDir)));
  }
  return found;
}

/**
 * The entries of every scope's `fixtures/` folders, in scope order and by label within a scope. The bundled root also
 * holds packs that do not ship, so there only the packs the bundle index lists are walked.
 */
export async function discoverFixtures(
  scopes: readonly { root: string; bundled: boolean }[]
): Promise<DiscoveredFixture[]> {
  const seen = new Set<string>();
  const found: DiscoveredFixture[] = [];
  for (const { root, bundled } of scopes) {
    if (!(await exists(root))) continue;
    // Path targets are compared by real path, so the walk starts from the scope's own
    // (e.g. macOS /tmp → /private/tmp). Below it a linked pack keeps the path it is
    // walked by, which its label and scope come from.
    const scopeRoot = await realpath(root).catch(() => root);
    const starts = bundled
      ? (await readBundleIndex()).map(pack => join(scopeRoot, pack))
      : [scopeRoot];
    const walked = await Promise.all(starts.map(dir => fixturesBelow(scopeRoot, dir)));
    // `readdir` order differs between machines, and this order reaches the report a human
    // reads. This sort alone defines it; nothing downstream reorders.
    for (const fixture of walked.flat().sort((a, b) => (a.label < b.label ? -1 : 1))) {
      // Keyed on the scope-relative label, not the absolute path: an absolute path is
      // unique per scope by construction, so keying on it would never dedup anything and
      // a project copy of a bundled workflow would run both fixtures. The label is what
      // makes an override shadow the copy it overrides, matching how `workflow-discovery`
      // resolves the same scope chain for the workflow files themselves.
      if (seen.has(fixture.label)) continue;
      seen.add(fixture.label);
      found.push(fixture);
    }
  }
  return found;
}
