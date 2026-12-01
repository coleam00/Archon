/**
 * The checks a pull request's base branch requires, read from GitHub's own policy: the
 * branch's rulesets and its classic protection. A required check that has not reported on
 * the commit yet is a pending unit, named as GitHub's checks page names it, `expected`.
 */
import { z } from 'zod';
import type { RepoRef } from '@archon/forge';
import { type CheckObservation, summarizeChecks } from '@archon/forge/operations';
import { githubPages, githubRequest, location, type Fetch } from './api';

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
 * failed for any reason or took longer than `timeoutMs`. The required set comes from the
 * branch's rulesets and its classic protection; with either unread it is not known, and
 * reading it as empty would settle a commit before a required check has reported. Only
 * settlement reads `required`, so unknown never costs a caller of `checks.state` its checks.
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
  const controller = new AbortController();
  const timer = setTimeout(
    () =>
      controller.abort(
        new Error(`the branch policy read did not answer within ${String(timeoutMs)} ms`)
      ),
    timeoutMs
  );
  const expired = new Promise<never>((_, reject) =>
    controller.signal.addEventListener('abort', () => reject(controller.signal.reason), {
      once: true,
    })
  );
  // The requests are aborted too, so a stalled read does not outlive the operation.
  const bounded: Fetch = (input, init) => fetchImpl(input, { ...init, signal: controller.signal });
  try {
    const contexts = await Promise.race([
      requiredContexts(bounded, token, repo, branch, controller),
      expired,
    ]);
    return { contexts, reason: null };
  } catch (error) {
    return { contexts: null, reason: error instanceof Error ? error.message : String(error) };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * The contexts `branch` requires: its rulesets and its classic protection. The first of the
 * two reads to fail aborts the other, so a failure comes back at once instead of waiting out
 * the timeout beside a request that can no longer answer.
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
    ).catch(abortSibling),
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
