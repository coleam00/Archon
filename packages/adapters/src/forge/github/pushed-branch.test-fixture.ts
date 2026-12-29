/** A fake GitHub holding one branch `dev` whose pushes each ran some workflows. */

type Conclusion = 'success' | 'failure' | 'cancelled';

/**
 * One workflow run a push started: how it ended (null while it runs), and its checks by name.
 * A run cancelled before its jobs began has no checks.
 */
export interface PushedRun {
  workflow: number;
  conclusion: Conclusion | null;
  checks: Record<string, Conclusion | null>;
}

export interface Pushed {
  commit: string;
  runs: PushedRun[];
  /** Defaults to `pr_merge`, as GitHub's activity log names a merged pull request. */
  activity?: string;
}

/**
 * `pushes` newest first; the first is the head. `log` is what the activity log lists, all of
 * them unless it lags. `reads` records the commits whose checks were read, in order.
 */
export function pushedBranchGitHub(
  repo: string,
  pushes: readonly Pushed[],
  log: readonly Pushed[] = pushes
) {
  const reads: string[] = [];
  const json = (value: unknown): Response => Response.json(value);
  const order = (commit: string): number => pushes.findIndex(push => push.commit === commit);
  // Ids grow with time: a newer push has higher ones, and so has a run listed later.
  const runId = (commit: string, index: number): number =>
    (pushes.length - order(commit)) * 100 + index;
  const state = (conclusion: Conclusion | null) => ({
    status: conclusion === null ? 'in_progress' : 'completed',
    conclusion,
  });
  /** Reads of one commit: its workflow runs, their checks, and no commit status. */
  const commitRead = (url: URL, path: string): Response => {
    const commit = url.searchParams.get('head_sha') ?? /^commits\/([^/]+)\//.exec(path)?.[1] ?? '';
    const push = pushes.find(candidate => candidate.commit === commit);
    if (push === undefined) throw new Error(`Unexpected URL: ${url.href}`);
    if (path === 'actions/runs') {
      reads.push(commit);
      return json({
        total_count: push.runs.length,
        workflow_runs: push.runs.map((run, index) => ({
          id: runId(commit, index),
          head_sha: commit,
          check_suite_id: runId(commit, index),
          workflow_id: run.workflow,
          event: 'push',
          head_branch: 'dev',
          run_attempt: 1,
          ...state(run.conclusion),
        })),
      });
    }
    if (path.endsWith('/check-runs'))
      return json({
        check_runs: push.runs.flatMap((run, index) =>
          Object.entries(run.checks).map(([name, conclusion], nth) => ({
            id: runId(commit, index) * 100 + nth,
            name,
            head_sha: commit,
            app: { slug: 'github-actions' },
            check_suite: { id: runId(commit, index) },
            ...state(conclusion),
          }))
        ),
      });
    if (path.endsWith('/statuses')) return json([]);
    throw new Error(`Unexpected URL: ${url.href}`);
  };
  const fetchImpl = async (input: string | URL | Request): Promise<Response> => {
    const url = new URL(String(input));
    const path = url.pathname.replace(`/repos/${repo}/`, '');
    if (path === 'git/ref/heads/dev')
      return json({ ref: 'refs/heads/dev', object: { sha: pushes[0]?.commit } });
    if (path === 'branches/dev') return json({});
    if (path === 'rules/branches/dev') return json([]);
    if (path === 'activity' && url.searchParams.get('ref') === 'refs/heads/dev')
      return json(
        log.map(push => ({ activity_type: push.activity ?? 'pr_merge', after: push.commit }))
      );
    const compared = /^compare\/(.+)\.\.\.(.+)$/.exec(path);
    if (compared) {
      const [since, commit] = [order(compared[1] ?? ''), order(compared[2] ?? '')];
      return json({ status: since === commit ? 'identical' : commit < since ? 'ahead' : 'behind' });
    }
    return commitRead(url, path);
  };
  return { fetch: fetchImpl, reads };
}

const TESTS = 1;
const END_TO_END = 2;
const suite = (conclusion: Conclusion | null): PushedRun => ({
  workflow: TESTS,
  conclusion,
  checks: { 'Test Suite': conclusion },
});

/** The Test Suite passed, failed, or still runs. */
export const green = [suite('success')];
export const red = [suite('failure')];
export const running = [suite(null)];
/** The run was cancelled, and its aggregate job failed because of that. */
export const cancelledWithFailedJob: PushedRun[] = [
  {
    workflow: TESTS,
    conclusion: 'cancelled',
    checks: { test: 'cancelled', 'Test Suite': 'failure' },
  },
];
/** The run was cancelled before it began; only another workflow's check, green, is left. */
export const cancelledBeforeItBegan: PushedRun[] = [
  { workflow: TESTS, conclusion: 'cancelled', checks: {} },
  { workflow: END_TO_END, conclusion: 'success', checks: { 'end-to-end': 'success' } },
];
