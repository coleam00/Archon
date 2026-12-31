import { dirname, join } from 'node:path';
import { GROUP_TIMING_LINE, normalTestGroups, recordedWeights } from './package-test-groups';

/**
 * Rewrites `scripts/test-weights.json` from the Windows test jobs (`test-windows`) of one CI
 * run. Only a push to `main`, a scheduled run on `dev` that ran them, a dispatch, or a pull
 * request whose change runs every job runs them, so use one of those runs:
 *
 *   bun scripts/update-test-weights.ts <run-id>
 *
 * `package-tests.ts` ends every group with a `◀ <package> <first selector> <seconds>s ...` line, and
 * `partitionTestGroups` splits a shard into parts by these times. Windows is the slower leg, so
 * its times decide the split for both. Only what moves the split is written (`recordedWeights`):
 * groups of five seconds or more that this checkout still has. The weights only balance the
 * parts; a stale or missing weight never drops a group. The release skill refreshes the table at
 * every release; refresh it sooner when a part runs visibly longer than its sibling.
 */

const REPO = 'coleam00/Archon';
const WEIGHTS_PATH = join(import.meta.dir, 'test-weights.json');

function gh(path: string): string {
  // Job logs carry the runners' colour codes; gh refuses to print them without the flag.
  const result = Bun.spawnSync(['gh', 'api', '--allow-escape-sequences', path], {
    stdout: 'pipe',
    stderr: 'pipe',
  });
  if (result.exitCode !== 0) {
    throw new Error(`gh api ${path} failed: ${result.stderr.toString().trim()}`);
  }
  return result.stdout.toString();
}

const runId = Bun.argv[2];
if (runId === undefined || !/^\d+$/.test(runId)) {
  console.error('Usage: bun scripts/update-test-weights.ts <run-id>');
  process.exit(1);
}

const { jobs } = JSON.parse(gh(`repos/${REPO}/actions/runs/${runId}/jobs?per_page=100`)) as {
  jobs: { id: number; name: string; conclusion: string | null }[];
};
const windowsTestJobs = jobs.filter(job => job.name.startsWith('test-windows ('));
if (windowsTestJobs.length === 0) throw new Error(`Run ${runId} has no Windows test jobs`);

const measured: Record<string, Record<string, number>> = {};
for (const job of windowsTestJobs) {
  if (job.conclusion !== 'success')
    throw new Error(`${job.name} finished ${String(job.conclusion)}`);
  for (const line of gh(`repos/${REPO}/actions/jobs/${String(job.id)}/logs`)
    .replaceAll(/\x1b\[[0-9;]*m/g, '')
    .split('\n')) {
    const match = GROUP_TIMING_LINE.exec(line);
    if (match === null) continue;
    const [, packageName, selector, seconds] = match;
    measured[packageName] ??= {};
    measured[packageName][selector] = Number(seconds);
  }
}

const PACKAGES = join(import.meta.dir, '..', 'packages');
const weights: Record<string, Record<string, number>> = {};
for (const path of new Bun.Glob('*/package.json').scanSync({ cwd: PACKAGES })) {
  const manifestPath = join(PACKAGES, path);
  const manifest = (await Bun.file(manifestPath).json()) as { name: string };
  const times = measured[manifest.name];
  if (times === undefined) continue;
  const recorded = recordedWeights(times, normalTestGroups(dirname(manifestPath), manifest).groups);
  if (Object.keys(recorded).length > 0) weights[manifest.name] = recorded;
}

const sorted = Object.fromEntries(
  Object.keys(weights)
    .sort()
    .map(name => [
      name,
      Object.fromEntries(Object.entries(weights[name]).sort(([a], [b]) => (a < b ? -1 : 1))),
    ])
);
await Bun.write(WEIGHTS_PATH, `${JSON.stringify(sorted, null, 2)}\n`);
console.log(
  `Wrote ${String(Object.values(weights).reduce((n, w) => n + Object.keys(w).length, 0))} group weights to ${WEIGHTS_PATH}`
);
