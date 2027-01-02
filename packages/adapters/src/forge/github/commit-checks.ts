/**
 * Checks on one GitHub commit: `checks.state` reads them at a pull request's head,
 * `checks.commit` at a given revision, at the default branch's head or at a named branch's
 * head, or its newest commit since a given one whose checks decide. A pull request's base and
 * a named branch both get their required set from `required-checks.ts`. A named branch counts
 * only the checks its pushes ran and did not cancel.
 */
import { z } from 'zod';
import { checkPhase, checkResult } from './normalize-event';
import {
  type CheckObservation,
  type ForgeError,
  type ForgeRequest,
  type ForgeResponse,
  concludedCheckStates,
  decidesBranch,
  summarizeChecks,
} from '@archon/forge/operations';
import type { RepoRef } from '@archon/forge';
import { GitHubError, githubRequest, type Fetch } from '@archon/core/github-auth/github-client';
import { githubGraphql, githubPages, githubRepository, location } from './api';
import { readRequiredContexts, type RequiredContextsRead, requiredSet } from './required-checks';
import { type ListedWorkflowRun, readWorkflowRuns } from './workflow-runs';

const pullRequestSchema = z.object({
  head: z.object({ sha: z.string().min(1) }),
  base: z.object({ ref: z.string().min(1) }),
});
const checkRunSchema = z.object({
  id: z.number().int(),
  name: z.string().min(1),
  status: z.string().min(1),
  conclusion: z.string().nullable().optional(),
  head_sha: z.string().optional(),
  check_suite: z.object({ id: z.number().int() }).nullable().optional(),
  app: z.object({ slug: z.string().nullable().optional() }).nullable().optional(),
});
const checkRunsPageSchema = z.object({ check_runs: z.array(checkRunSchema) });
const statusSchema = z.object({
  id: z.union([z.string().min(1), z.number().int()]),
  context: z.string().min(1),
  state: z.string().min(1),
});
const statusesPageSchema = z.array(statusSchema);
const defaultBranchSchema = z.object({
  repository: z
    .object({
      defaultBranchRef: z
        .object({ name: z.string().min(1), target: z.object({ oid: z.string().min(1) }) })
        .nullable(),
    })
    .nullable(),
});

function failure(operationId: string, error: ForgeError): ForgeResponse {
  return { operationId, ok: false, error };
}

function checkRunObservation(run: z.infer<typeof checkRunSchema>): CheckObservation {
  const nativeResult = run.conclusion ?? null;
  const normalizedResult = checkResult(nativeResult);
  const phase = checkPhase(run.status);
  if (phase === 'pending' || phase === 'running') {
    return {
      unit: { kind: 'check', id: String(run.id), name: run.name },
      nativeState: run.status,
      phase,
      nativeResult,
      result: normalizedResult,
      state: 'pending',
    };
  }
  const state =
    run.status !== 'completed' || normalizedResult === null
      ? 'unknown'
      : concludedCheckStates[normalizedResult];
  return {
    unit: { kind: 'check', id: String(run.id), name: run.name },
    nativeState: run.status,
    phase: checkPhase(run.status),
    nativeResult,
    result: normalizedResult,
    state,
  };
}

function statusObservation(status: z.infer<typeof statusSchema>): CheckObservation {
  const state =
    status.state === 'pending'
      ? 'pending'
      : status.state === 'success'
        ? 'green'
        : status.state === 'failure' || status.state === 'error'
          ? 'red'
          : 'unknown';
  return {
    unit: { kind: 'commit_status', id: String(status.id), name: status.context },
    nativeState: status.state,
    phase: checkPhase(status.state),
    nativeResult: status.state,
    result:
      status.state === 'pending'
        ? null
        : checkResult(status.state === 'error' ? 'failure' : status.state),
    state,
  };
}

type CheckRun = z.infer<typeof checkRunSchema>;

/**
 * GitHub's `filter=latest` is per check suite, so a commit with two suites of one
 * workflow (a cancelled run and its replacement) lists every job twice. A check is a
 * name within one Actions workflow, or within one other app; only the suite holding
 * its newest run counts. Check-run IDs grow with creation, so a rerun of an older
 * suite becomes the newest again. Runs whose workflow cannot be identified stay
 * scoped to their own suite, so they are never hidden by another suite's result.
 */
function latestCheckRuns(
  runs: CheckRun[],
  workflowOf: (run: CheckRun) => ListedWorkflowRun | undefined
): CheckRun[] {
  const checkKey = (run: CheckRun): string => {
    const workflow = workflowOf(run);
    if (workflow) return `workflow:${String(workflow.workflow_id)}:${run.name}`;
    const app = run.app?.slug;
    if (app && app !== 'github-actions') return `app:${app}:${run.name}`;
    return `suite:${String(run.check_suite?.id ?? null)}:${run.name}`;
  };
  const newest = new Map<string, CheckRun>();
  for (const run of runs) {
    const key = checkKey(run);
    const current = newest.get(key);
    if (!current || run.id > current.id) newest.set(key, run);
  }
  // Same-name runs inside the newest suite are distinct units and all survive.
  return runs.filter(run => newest.get(checkKey(run))?.check_suite?.id === run.check_suite?.id);
}

/**
 * The newest run of every check and the latest status per context on `revision`, with each
 * run's rerun group. With `pushedTo`, only the Actions runs a push to that branch started
 * count: a dispatch, a schedule, or a push to another branch at the same commit (a release
 * branch cut at the head) and their checks are left out first, so such a run never hides the
 * branch's check, and its pending state does not hold the read open. The checks of a cancelled
 * run are left out as well, an aggregate job that failed only because of the cancel included,
 * and `runsCancelled` says that a workflow's newest run was one. A check of another app, a
 * commit status, and an Actions check whose run is not listed say nothing typed about their
 * trigger, so they stay. Null counts every run.
 */
async function readCommitChecks(
  fetchImpl: Fetch,
  token: string,
  repo: RepoRef,
  revision: string,
  pushedTo: string | null
): Promise<{
  units: CheckObservation[];
  summary: ReturnType<typeof summarizeChecks>;
  approvalPending: boolean;
  runsPending: boolean;
  runsCancelled?: boolean;
}> {
  const { root, path } = location(repo);
  const ref = encodeURIComponent(revision);
  // Actions runs are read before the checks, so a run this read saw completed has every job
  // of it in the check read. Read together, a run could complete between the two reads, and
  // its last job's check would be missing while `runsPending` already says finished.
  const listed = await readWorkflowRuns(fetchImpl, token, repo, revision);
  const pushed = listed.filter(run => run.event === 'push' && run.head_branch === pushedTo);
  const workflows =
    pushedTo === null ? listed : pushed.filter(run => run.conclusion !== 'cancelled');
  // A run's checks are the check runs of its check suite.
  const otherSuites = new Set(
    listed.flatMap(run =>
      !workflows.includes(run) && run.check_suite_id !== null ? [run.check_suite_id] : []
    )
  );
  const [allRuns, allStatuses] = await Promise.all([
    githubPages(
      fetchImpl,
      token,
      `${root}/repos/${path}/commits/${ref}/check-runs?filter=latest`,
      value => checkRunsPageSchema.parse(value).check_runs
    ),
    githubPages(fetchImpl, token, `${root}/repos/${path}/commits/${ref}/statuses`, value =>
      statusesPageSchema.parse(value)
    ),
  ]);
  const runs = allRuns.filter(run => {
    const suite = run.check_suite?.id;
    return suite == null || !otherSuites.has(suite);
  });

  // GitHub returns statuses newest first. Context names are case-insensitive, so the
  // first row for each folded context is the authoritative latest status unit.
  const contexts = new Set<string>();
  const statuses = allStatuses.filter(status => {
    const context = status.context.toLowerCase();
    if (contexts.has(context)) return false;
    contexts.add(context);
    return true;
  });
  const workflowOf = (run: CheckRun): ListedWorkflowRun | undefined => {
    const associated = workflows.filter(
      workflow => workflow.head_sha === revision && workflow.check_suite_id === run.check_suite?.id
    );
    return associated.length === 1 ? associated[0] : undefined;
  };
  const units = [
    ...latestCheckRuns(runs, workflowOf).map(run => {
      const workflow = workflowOf(run);
      return {
        ...checkRunObservation(run),
        rerun:
          run.app?.slug === 'github-actions' && run.head_sha === revision && workflow
            ? { id: String(workflow.id), attempt: workflow.run_attempt }
            : null,
      };
    }),
    ...statuses.map(status => ({ ...statusObservation(status), rerun: null })),
  ];
  return {
    units,
    summary: summarizeChecks(units),
    approvalPending:
      workflows.some(run => run.head_sha === revision && run.conclusion === 'action_required') ||
      units.some(unit => unit.result === 'action_required'),
    // A queued run may have no check run yet, and a run waiting for approval has not run its
    // jobs, so the units alone can read as finished. Check suites of other apps are not read:
    // GitHub leaves a suite queued forever for an installed app that reports no check.
    runsPending: workflows.some(
      run =>
        run.head_sha === revision &&
        (run.status !== 'completed' || run.conclusion === 'action_required')
    ),
    ...(pushedTo === null ? {} : { runsCancelled: newestRunCancelled(pushed) }),
  };
}

/** Whether the newest run of some workflow among `runs` was cancelled. Run ids grow. */
function newestRunCancelled(runs: readonly ListedWorkflowRun[]): boolean {
  const newest = new Map<number, ListedWorkflowRun>();
  for (const run of runs) {
    const current = newest.get(run.workflow_id);
    if (!current || Number(run.id) > Number(current.id)) newest.set(run.workflow_id, run);
  }
  return [...newest.values()].some(run => run.conclusion === 'cancelled');
}

export async function handleGithubChecksState(
  request: Extract<ForgeRequest, { op: 'checks.state' }>,
  fetchImpl: Fetch,
  token: string
): Promise<ForgeResponse> {
  const { root, path } = location(request.ref.repo);
  const pull = pullRequestSchema.parse(
    await githubRequest(
      fetchImpl,
      token,
      `${root}/repos/${path}/pulls/${String(request.ref.number)}`
    )
  );
  const revision = request.revision ?? pull.head.sha;
  return {
    operationId: request.operationId,
    ok: true,
    result: {
      op: 'checks.state',
      value: {
        ref: request.ref,
        revision,
        ...(await readChecksRequiredBy(
          fetchImpl,
          token,
          request.ref.repo,
          revision,
          readRequiredContexts(fetchImpl, token, request.ref.repo, pull.base.ref),
          null
        )),
      },
    },
  };
}

/**
 * The checks on `revision` and the set `policyRead` requires of them. The policy read runs
 * beside the checks read and is bounded, so a slow policy costs `required`, never the checks.
 * `pushedTo` as for `readCommitChecks`.
 */
async function readChecksRequiredBy(
  fetchImpl: Fetch,
  token: string,
  repo: RepoRef,
  revision: string,
  policyRead: Promise<RequiredContextsRead>,
  pushedTo: string | null
) {
  const [checks, policy] = await Promise.all([
    readCommitChecks(fetchImpl, token, repo, revision, pushedTo),
    policyRead,
  ]);
  return {
    ...checks,
    required: policy.contexts === null ? null : requiredSet(policy.contexts, checks.units),
    requiredUnknownReason: policy.reason,
  };
}

type BranchAt = Exclude<Extract<ForgeRequest, { op: 'checks.commit' }>['at'], { kind: 'revision' }>;

/** The branch `at` chooses and its head, or null when GitHub shows no such branch. */
async function branchHead(
  fetchImpl: Fetch,
  token: string,
  repo: RepoRef,
  at: BranchAt
): Promise<{ branch: string; revision: string } | null> {
  if (at.kind === 'branch') return namedBranchHead(fetchImpl, token, repo, at.name);
  const { owner, repo: name } = githubRepository(repo);
  const ref = defaultBranchSchema.parse(
    await githubGraphql(
      fetchImpl,
      token,
      repo,
      'query($owner:String!,$name:String!){repository(owner:$owner,name:$name){defaultBranchRef{name target{oid}}}}',
      { owner, name }
    )
  ).repository?.defaultBranchRef;
  return ref ? { branch: ref.name, revision: ref.target.oid } : null;
}

/** Read over REST: observe polls it, and GitHub answers no GraphQL query as unchanged. */
async function namedBranchHead(
  fetchImpl: Fetch,
  token: string,
  repo: RepoRef,
  branch: string
): Promise<{ branch: string; revision: string } | null> {
  const { root, path } = location(repo);
  const url = `${root}/repos/${path}/git/ref/heads/${encodeURIComponent(branch)}`;
  const refSchema = z.object({
    ref: z.literal(`refs/heads/${branch}`),
    object: z.object({ sha: z.string().min(1) }),
  });
  try {
    const ref = refSchema.parse(await githubRequest(fetchImpl, token, url));
    return { branch, revision: ref.object.sha };
  } catch (error) {
    if (error instanceof GitHubError && error.detail.kind === 'not_found') return null;
    throw error;
  }
}

/**
 * The most pushes, the head included, a read since a commit looks back through. One plugin call
 * walks them all inside `FORGE_PLUGIN_TIMEOUT_MS`, at about a second each.
 */
const PUSHES_READ = 15;
const pushesSchema = z.array(
  z.object({ activity_type: z.string().min(1), after: z.string().min(1) })
);
const comparisonSchema = z.object({ status: z.string() });

/**
 * The commits pushed to `branch` before its head, newest first, from GitHub's log of pushes.
 * Each is a commit whose checks the branch ran, which the commit history does not tell. The
 * list ends with the commit that created the branch or was forced onto it: one pushed before
 * that may not be on the branch. The log may be behind the head, and then lacks it.
 */
async function pushesBefore(
  fetchImpl: Fetch,
  token: string,
  repo: RepoRef,
  branch: string,
  head: string
): Promise<string[]> {
  const { root, path } = location(repo);
  const ref = encodeURIComponent(`refs/heads/${branch}`);
  const pushes = pushesSchema.parse(
    await githubRequest(
      fetchImpl,
      token,
      `${root}/repos/${path}/activity?ref=${ref}&per_page=${String(PUSHES_READ)}`
    )
  );
  const headAt = pushes.findIndex(push => push.after === head);
  const commits: string[] = [];
  for (const { activity_type: type, after } of pushes.slice(Math.max(headAt, 0))) {
    if (after !== head) commits.push(after);
    if (type === 'force_push' || type === 'branch_creation') break;
  }
  return commits;
}

/** Whether `commit` is `since` or has it in its history. Page 2 leaves out the file list. */
async function isAtOrAfter(
  fetchImpl: Fetch,
  token: string,
  repo: RepoRef,
  commit: string,
  since: string
): Promise<boolean> {
  const { root, path } = location(repo);
  const range = `${encodeURIComponent(since)}...${encodeURIComponent(commit)}`;
  const { status } = comparisonSchema.parse(
    await githubRequest(
      fetchImpl,
      token,
      `${root}/repos/${path}/compare/${range}?per_page=1&page=2`
    )
  );
  return status === 'ahead' || status === 'identical';
}

/**
 * The checks of the branch `at` names, whose head is `head`: those on the head, or with
 * `sinceCommit` those on the newest push since that commit that decides (`decidesBranch`, or
 * the named `checks` alone). A commit that says nothing, because its checks still run, were
 * cancelled or never ran, leaves the answer to the push before it. When none decides, the
 * head answers.
 */
async function readBranchChecks(
  fetchImpl: Fetch,
  token: string,
  repo: RepoRef,
  at: Extract<BranchAt, { kind: 'branch' }>,
  head: string
) {
  const { name, sinceCommit, checks } = at;
  const policy = readRequiredContexts(fetchImpl, token, repo, name);
  const readAt = async (revision: string) => ({
    revision,
    ...(await readChecksRequiredBy(fetchImpl, token, repo, revision, policy, name)),
  });
  const decides = (read: Awaited<ReturnType<typeof readAt>>): boolean => {
    if (checks === undefined) return decidesBranch(read);
    const { counts } = requiredSet(checks, read.units).summary;
    return counts.red > 0 || counts.pending === 0;
  };
  const atHead = await readAt(head);
  if (sinceCommit === undefined || sinceCommit === head || decides(atHead)) return atHead;
  for (const revision of await pushesBefore(fetchImpl, token, repo, name, head)) {
    const older = await readAt(revision);
    // The push log alone does not say which side of `sinceCommit` a commit is on: that commit
    // may lie inside a push, or before every push read.
    if (decides(older))
      return (await isAtOrAfter(fetchImpl, token, repo, revision, sinceCommit)) ? older : atHead;
    if (revision === sinceCommit) break;
  }
  return atHead;
}

export async function handleGithubChecksCommit(
  request: Extract<ForgeRequest, { op: 'checks.commit' }>,
  fetchImpl: Fetch,
  token: string
): Promise<ForgeResponse> {
  const { at, repo } = request;
  const head =
    at.kind === 'revision'
      ? { branch: null, revision: at.revision }
      : await branchHead(fetchImpl, token, repo, at);
  if (!head)
    return failure(request.operationId, {
      kind: 'not_found',
      message:
        at.kind === 'branch'
          ? `${repo.path} has no branch ${at.name} this credential can see`
          : `${repo.path} reports no default branch`,
    });
  // Only a named branch carries its required set, and reads only the checks its pushes ran
  // (see `checksCommitRequestSchema`): the other forms answer as they always have.
  const value =
    at.kind === 'branch'
      ? await readBranchChecks(fetchImpl, token, repo, at, head.revision)
      : await readCommitChecks(fetchImpl, token, repo, head.revision, null);
  return {
    operationId: request.operationId,
    ok: true,
    result: { op: 'checks.commit', value: { repo, ...head, ...value } },
  };
}
