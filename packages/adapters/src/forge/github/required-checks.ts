/**
 * The checks a pull request's base branch requires, read from GitHub's own policy: the
 * branch's rulesets and its classic protection. A required check that has not reported on
 * the commit yet is a pending unit, named as GitHub's checks page names it, `expected`.
 */
import { z } from 'zod';
import type { RepoRef } from '@archon/forge';
import { type CheckObservation, summarizeChecks } from '@archon/forge/operations';
import { GitHubError, githubRequest, type Fetch } from '@archon/core/github-auth/github-client';
import { githubPages, location } from './api';

const ruleSchema = z.object({ type: z.string(), parameters: z.unknown().optional() });
const statusParametersSchema = z.object({
  required_status_checks: z.array(z.object({ context: z.string().min(1) })),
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
 * would settle a commit before a required check has reported. The one exception is a rulesets
 * read GitHub refuses with an authorization HTTP 403, the kind `rateLimited` in `api.ts` does
 * not claim, while the classic branch read of the same observation succeeds: the refusal is
 * taken to mean the repository cannot have rulesets, so classic protection still supplies any
 * required contexts. Only settlement reads `required`, so unknown never costs a caller of
 * `checks.state` its checks.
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
 * whose answer can no longer matter; the exception is a rulesets refusal taken for no
 * rulesets, which leaves the classic read running as the evidence for it.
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
  const classicRead = githubRequest(fetchImpl, token, `${root}/repos/${path}/branches/${ref}`)
    .then(value => branchSchema.parse(value))
    .catch(abortSibling);
  const [rules, classic] = await Promise.all([
    // Active rules on the branch, inherited ones included.
    githubPages(fetchImpl, token, `${root}/repos/${path}/rules/branches/${ref}`, value =>
      z.array(ruleSchema).parse(value)
    ).catch(async error => {
      if (!refusedWithoutRateLimit(error)) return abortSibling(error);
      // `rules/branches` is a read-level endpoint: a token that can read the repository gets
      // 200 on a Pro or Team repository, and only a private repository on GitHub Free answers
      // 403 for lack of the feature. This observation's own classic read is what proves the
      // token can read the repository, so it is waited for rather than aborted.
      const read = await classicRead.then(
        () => true,
        () => false
      );
      return read ? [] : abortSibling(error);
    }),
    classicRead,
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
 * A rulesets refusal taken to mean the repository is a private one on GitHub Free: an
 * authorization HTTP 403, which is how `api.ts` classifies a 403 that `rateLimited` does not
 * claim.
 */
function refusedWithoutRateLimit(error: unknown): boolean {
  return (
    error instanceof GitHubError &&
    error.detail.kind === 'authorization' &&
    error.detail.status === 403
  );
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
