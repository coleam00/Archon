/**
 * Where dry-run fixtures are found: the `fixtures/` folders of each workflow scope, and what
 * each holds. `fixture-runner.ts` selects from these and runs them.
 */
import { readdir, realpath, stat } from 'node:fs/promises';
import { join, relative, sep } from 'node:path';
import { createLogger } from '@archon/paths';
import { readBundleIndex } from './defaults/bundle-inventory';
import { FIXTURE_SUFFIX, FIXTURES_DIR } from './fixture-layout';
import { parseYaml } from './loader';

/** Lazy-initialized logger (deferred so test mocks can intercept createLogger) */
let cachedLog: ReturnType<typeof createLogger> | undefined;
function getLog(): ReturnType<typeof createLogger> {
  cachedLog ??= createLogger('workflow.fixture-runner');
  return cachedLog;
}

// Discovery walks user directories. This is a hang-guard margin for a pathological
// tree, not a mirror of discovery's cap (MAX_DISCOVERY_DEPTH is 1, and the catalog
// reaches one packaged-scanner level deeper): fixtures below the catalog's reach are
// discovered here but can never match a loadable workflow.
const MAX_WALK_DEPTH = 12;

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
  readonly path: string;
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
  return entries
    .filter(entry => !entry.name.startsWith('.') || entry.name.endsWith(FIXTURE_SUFFIX))
    .map(entry => {
      const ignored = !entry.name.endsWith(FIXTURE_SUFFIX);
      const name = ignored && entry.isDirectory() ? `${entry.name}/` : entry.name;
      return {
        label: [...dirs, FIXTURES_DIR, name].join('/'),
        dirs,
        path: join(fixturesDir, entry.name),
        workflowNames,
        ignored,
      };
    });
}

/** Depth-first walk below one scope root, in whatever order the filesystem yields. */
async function walkForFixtures(
  scopeRoot: string,
  dir: string,
  depth: number
): Promise<DiscoveredFixture[]> {
  if (depth > MAX_WALK_DEPTH) return [];
  const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
  const found: DiscoveredFixture[] = [];
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const path = join(dir, entry.name);
    found.push(
      ...(entry.name === FIXTURES_DIR
        ? await fixturesInDir(scopeRoot, dir, path)
        : await walkForFixtures(scopeRoot, path, depth + 1))
    );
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
    // Path targets compare against fixture paths by real path, so discovery reports
    // canonical spellings and a target spelled through a symlink still matches
    // (e.g. macOS /tmp → /private/tmp).
    const scopeRoot = await realpath(root).catch(() => root);
    const starts = bundled
      ? (await readBundleIndex()).map(pack => join(scopeRoot, pack))
      : [scopeRoot];
    const walked = await Promise.all(starts.map(dir => walkForFixtures(scopeRoot, dir, 0)));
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
