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
 * The contexts `branch` requires, from both of GitHub's policy sources, or null when the
 * token may not read the policy (GitHub answers 401, 403 or 404, as for a private repository
 * without Contents read). Null is the contract's "required set not established": the check
 * facts are still returned, and nothing settles on them. Any other failed read fails the
 * observation, since an empty set would read as "nothing required" and settle too early.
 */
export async function requiredContexts(
  fetchImpl: Fetch,
  token: string,
  repo: RepoRef,
  branch: string
): Promise<string[] | null> {
  const { root, path } = location(repo);
  const ref = encodeURIComponent(branch);
  let rules: z.infer<typeof ruleSchema>[];
  let classic: z.infer<typeof branchSchema>;
  try {
    [rules, classic] = await Promise.all([
      // Active rules on the branch, inherited ones included.
      githubPages(fetchImpl, token, `${root}/repos/${path}/rules/branches/${ref}`, value =>
        z.array(ruleSchema).parse(value)
      ),
      githubRequest(fetchImpl, token, `${root}/repos/${path}/branches/${ref}`).then(value =>
        branchSchema.parse(value)
      ),
    ]);
  } catch (error) {
    if (
      error instanceof GitHubError &&
      (error.detail.kind === 'authorization' || error.detail.kind === 'not_found')
    )
      return null;
    throw error;
  }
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
 * The required set for `units`: the units each required context names, and a pending unit
 * for each context that has not reported; null when the contexts could not be read. With no
 * context it is a known empty set. A context names check runs by exact name and commit
 * statuses by case-folded context, as GitHub matches them. A required check's app (`integration_id`) is not matched: a check of that
 * name from another app counts.
 */
export function requiredSet(
  contexts: readonly string[] | null,
  units: readonly CheckObservation[]
): { units: CheckObservation[]; summary: ReturnType<typeof summarizeChecks> } | null {
  if (contexts === null) return null;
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
