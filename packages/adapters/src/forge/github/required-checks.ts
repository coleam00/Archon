/**
 * The checks a pull request's base branch requires, read from GitHub's own policy: the
 * branch's rulesets and its classic protection. A required check that has not reported on
 * the commit yet is a pending unit, named as GitHub's checks page names it, `expected`.
 */
import { z } from 'zod';
import type { RepoRef } from '@archon/forge';
import { type CheckObservation, summarizeChecks } from '@archon/forge/operations';
import { GitHubError, githubPages, githubRequest, location, type Fetch } from './api';

const ruleSchema = z.object({ type: z.string(), parameters: z.unknown().optional() });
const statusParametersSchema = z.object({
  required_status_checks: z.array(z.object({ context: z.string().min(1) })),
});
const repositoryPolicyProbeSchema = z.object({
  private: z.boolean(),
  owner: z.object({ login: z.string().min(1), type: z.string().min(1) }),
});
const userPlanProbeSchema = z.object({
  login: z.string().min(1),
  plan: z.object({ name: z.string().min(1) }).optional(),
});
const branchSchema = z.object({
  protection: z
    .object({
      required_status_checks: z
        .object({
          enforcement_level: z.string().optional(),
          contexts: z.array(z.string().min(1)).optional(),
          checks: z.array(z.object({ context: z.string().min(1) })).optional(),
        })
        .nullable()
        .optional(),
    })
    .nullable()
    .optional(),
});

/**
 * How long the branch-policy read may take. It runs beside the checks read, well inside the
 * time the host gives a plugin process (`FORGE_PLUGIN_TIMEOUT_MS`), so a slow policy endpoint
 * costs `required`, never the check facts.
 */
const POLICY_READ_TIMEOUT_MS = 10_000;

/**
 * The contexts the branch `branch` requires, or why they are unknown: either policy read
 * failed or took longer than `timeoutMs`. The required set comes from the branch's rulesets
 * and its classic protection; with either unread it is not known, and reading it as empty
 * would settle a commit before a required check has reported. The one exception is a
 * rulesets read GitHub refuses for a private repository its authenticated GitHub Free personal
 * owner owns, which proves the repository cannot have rulesets; classic protection still
 * supplies any required contexts. Only settlement reads `required`, so unknown never costs
 * a caller of `checks.state` its checks.
 */
export type RequiredContextsRead =
  | { contexts: string[]; reason: null }
  | { contexts: null; reason: string };

export async function readRequiredContexts(
  fetchImpl: Fetch,
  token: string,
  repo: RepoRef,
  branch: string,
  timeoutMs = POLICY_READ_TIMEOUT_MS
): Promise<RequiredContextsRead> {
  const deadline = AbortSignal.timeout(timeoutMs);
  const sibling = new AbortController();
  // Every request is cancelled at the deadline or when its sibling fails, so neither
  // outlives the answer: the plugin process exits only once its event loop drains.
  const signal = AbortSignal.any([deadline, sibling.signal]);
  const bounded: Fetch = (input, init) => fetchImpl(input, { ...init, signal });
  try {
    return {
      contexts: await requiredContexts(bounded, token, repo, branch, sibling),
      reason: null,
    };
  } catch (error) {
    // githubSend reports an aborted request as a failed one; name the deadline instead.
    if (deadline.aborted)
      return {
        contexts: null,
        reason: `the branch policy read did not answer within ${String(timeoutMs)} ms`,
      };
    return { contexts: null, reason: error instanceof Error ? error.message : String(error) };
  }
}

/**
 * The contexts `branch` requires: its rulesets and its classic protection. The first of the
 * two reads to fail aborts the other, so the plugin process is not kept alive by a request
 * whose answer can no longer matter.
 */
async function requiredContexts(
  fetchImpl: Fetch,
  token: string,
  repo: RepoRef,
  branch: string,
  controller: AbortController
): Promise<string[]> {
  const { root, path } = location(repo);
  const ref = encodeURIComponent(branch);
  const abortSibling = (error: unknown): never => {
    controller.abort(error);
    throw error;
  };
  const [rules, classic] = await Promise.all([
    // Active rules on the branch, inherited ones included.
    githubPages(fetchImpl, token, `${root}/repos/${path}/rules/branches/${ref}`, value =>
      z.array(ruleSchema).parse(value)
    ).catch(async error => {
      const verdict = await rulesetsUnavailableOnFreePersonalRepo(fetchImpl, token, repo, error);
      if (verdict.unavailable) return [];
      return abortSibling(verdict.reason === undefined ? error : new Error(verdict.reason));
    }),
    githubRequest(fetchImpl, token, `${root}/repos/${path}/branches/${ref}`)
      .then(value => branchSchema.parse(value))
      .catch(abortSibling),
  ]);
  const contexts = rules
    .filter(rule => rule.type === 'required_status_checks')
    .flatMap(rule =>
      statusParametersSchema.parse(rule.parameters).required_status_checks.map(c => c.context)
    );
  const protection = classic.protection?.required_status_checks;
  if (protection && protection.enforcement_level !== 'off')
    contexts.push(
      ...(protection.contexts ?? []),
      ...(protection.checks ?? []).map(check => check.context)
    );
  return [...new Set(contexts)];
}

/**
 * What a rulesets refusal proves: the GitHub Free private-repository limitation, or why the
 * probe could not prove it when it can say.
 */
type FreeLimitationVerdict = { unavailable: true } | { unavailable: false; reason?: string };

/** The rulesets read was refused and the token cannot read the account plan at all. */
const APP_TOKEN_REASON =
  'the rulesets read was refused and this token cannot read the account plan (GET /user answers HTTP 403, as it does for a GitHub App installation token), so the required checks are unknown';

/** The rulesets read was refused and the token reads the signed-in user without its plan. */
const MISSING_SCOPE_REASON =
  'the rulesets read was refused and this token cannot read the account plan: a classic token needs the `user` scope for it, so the required checks are unknown';

/**
 * The verdict per repository, for the life of the process: the same repository's rulesets
 * read is refused on every wait, and each refusal costs two probe calls.
 * shortcut: keyed by repository alone, so a second credential for one repository in one
 * process reuses the first verdict; key by credential if that happens.
 */
const freeLimitationByRepository = new Map<string, FreeLimitationVerdict>();

/** Forget every remembered verdict; the tests clear it between cases. */
export function clearFreeLimitationProbeCache(): void {
  freeLimitationByRepository.clear();
}

/**
 * Whether a rulesets refusal is the GitHub Free private-repository limitation. GitHub's
 * response message is not inspected: only a structured HTTP 403 authorization refusal
 * followed by a probe proving the repository is private and owned by the authenticated
 * GitHub Free user counts. A rate limit, an organization repository, a GitHub App token,
 * a public repository, a paid plan, or any failed probe proves nothing and keeps the
 * required set unknown; when the probe can say why, its reason is reported instead.
 */
async function rulesetsUnavailableOnFreePersonalRepo(
  fetchImpl: Fetch,
  token: string,
  repo: RepoRef,
  error: unknown
): Promise<FreeLimitationVerdict> {
  if (
    !(
      error instanceof GitHubError &&
      error.detail.kind === 'authorization' &&
      error.detail.status === 403
    )
  )
    return { unavailable: false };
  const { root, path } = location(repo);
  const key = `${root}/${path}`;
  const remembered = freeLimitationByRepository.get(key);
  if (remembered !== undefined) return remembered;
  const verdict = await probeFreeLimitation(fetchImpl, token, root, path);
  freeLimitationByRepository.set(key, verdict);
  return verdict;
}

/** Probe the repository and the signed-in user for the Free limitation. */
async function probeFreeLimitation(
  fetchImpl: Fetch,
  token: string,
  root: string,
  path: string
): Promise<FreeLimitationVerdict> {
  let repository: z.infer<typeof repositoryPolicyProbeSchema>;
  try {
    repository = repositoryPolicyProbeSchema.parse(
      await githubRequest(fetchImpl, token, `${root}/repos/${path}`)
    );
  } catch {
    // A failed probe proves nothing; report the original rulesets refusal instead.
    return { unavailable: false };
  }
  if (!repository.private || repository.owner.type !== 'User') return { unavailable: false };
  let body: unknown;
  try {
    body = await githubRequest(fetchImpl, token, `${root}/user`);
  } catch (error) {
    // An installation token cannot read the signed-in user at all.
    if (
      error instanceof GitHubError &&
      error.detail.kind === 'authorization' &&
      error.detail.status === 403
    )
      return { unavailable: false, reason: APP_TOKEN_REASON };
    return { unavailable: false };
  }
  const user = userPlanProbeSchema.safeParse(body);
  if (!user.success) return { unavailable: false };
  if (user.data.plan === undefined) return { unavailable: false, reason: MISSING_SCOPE_REASON };
  return user.data.plan.name.toLowerCase() === 'free' &&
    user.data.login.toLowerCase() === repository.owner.login.toLowerCase()
    ? { unavailable: true }
    : { unavailable: false };
}

/**
 * The required set for `units`: the units each required context names, and a pending unit
 * for each context that has not reported. With no context it is a known empty set. A context names check runs by exact name and commit
 * statuses by case-folded context, as GitHub matches them. A required check's app (`integration_id`) is not matched: a check of that
 * name from another app counts.
 */
export function requiredSet(
  contexts: readonly string[],
  units: readonly CheckObservation[]
): { units: CheckObservation[]; summary: ReturnType<typeof summarizeChecks> } {
  const required = contexts.flatMap((context): CheckObservation[] => {
    const named = units.filter(unit =>
      unit.unit.kind === 'check'
        ? unit.unit.name === context
        : unit.unit.name.toLowerCase() === context.toLowerCase()
    );
    if (named.length > 0) return named;
    return [
      {
        unit: { kind: 'check', id: context, name: context },
        nativeState: 'expected',
        phase: 'pending',
        nativeResult: null,
        result: null,
        state: 'pending',
      },
    ];
  });
  return { units: required, summary: summarizeChecks(required) };
}
