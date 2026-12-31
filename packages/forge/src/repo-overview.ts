/**
 * `repo.overview`: one repository at a glance. An optional operation: a host offers what
 * it reads only for a plugin that declares it in `capabilities`.
 */

import { isoTime } from '@archon/provider-contract/iso-time';
import { z } from 'zod';
import { repoRefSchema } from './identity';
import { labelNamesSchema, subjectRecordSchema, workItemViewSchema } from './lifecycle';

const text = z.string().min(1);
const timestamp = isoTime({ offset: true });

/** The most items each list of one `repo.overview` holds, and the count when none is asked for. */
export const REPO_OVERVIEW_MAX_LIMIT = 20;
export const REPO_OVERVIEW_DEFAULT_LIMIT = 5;
/**
 * One repository at a glance: its facts, counts of its issues and pull requests, and the
 * most recently updated open ones. `since` starts the window of the two `_since` counts;
 * the caller chooses it. `limit` bounds each list.
 */
export const repoOverviewRequestSchema = z.object({
  operationId: text,
  op: z.literal('repo.overview'),
  repo: repoRefSchema,
  since: timestamp,
  limit: z.number().int().positive().max(REPO_OVERVIEW_MAX_LIMIT).optional(),
});
/** How many items a list holds, and `url`, the forge's own page for exactly that list. */
const repoOverviewStatSchema = z.object({ count: z.number().int().nonnegative(), url: z.url() });
/**
 * `issues_bugs` counts the open issues the forge classifies as bugs. The two `_actor`
 * counts are for the account the plugin's credential acts as, and their `url` shows that
 * account's list to whoever opens it. The two `_since` counts are pull requests merged
 * and issues closed at or after the request's `since`.
 */
export const repoOverviewStatsSchema = z
  .object({
    issues_open: repoOverviewStatSchema,
    issues_unlabeled: repoOverviewStatSchema,
    issues_bugs: repoOverviewStatSchema,
    issues_assigned_to_actor: repoOverviewStatSchema,
    prs_open: repoOverviewStatSchema,
    prs_draft: repoOverviewStatSchema,
    prs_review_requested_from_actor: repoOverviewStatSchema,
    prs_merged_since: repoOverviewStatSchema,
    issues_closed_since: repoOverviewStatSchema,
  })
  .partial();
export const repoOverviewItemSchema = subjectRecordSchema.extend({
  title: z.string(),
  updatedAt: timestamp,
  author: workItemViewSchema.shape.author,
  labels: labelNamesSchema.optional(),
  /** Only a pull request reports it. */
  is_draft: z.boolean().optional(),
});
/**
 * An optional key the plugin omits is a fact the forge or the plugin does not have; a
 * caller hides it and never reads it as zero or empty. Null is the forge's own answer
 * that there is none: no description, no release yet. `name` is the repository as the
 * forge displays it, `url` its web page, and `actor` the account the credential acts as.
 * Both lists hold open items, most recently updated first.
 */
export const repoOverviewSchema = z.object({
  repo: repoRefSchema,
  since: timestamp,
  url: z.url(),
  name: text,
  description: z.string().nullable().optional(),
  stars: z.number().int().nonnegative().optional(),
  forks: z.number().int().nonnegative().optional(),
  default_branch: text.optional(),
  latest_release: z.object({ name: text, url: z.url() }).nullable().optional(),
  actor: z.object({ login: text }).optional(),
  stats: repoOverviewStatsSchema,
  pull_requests: z.array(repoOverviewItemSchema).optional(),
  issues: z.array(repoOverviewItemSchema).optional(),
});
export type RepoOverview = z.infer<typeof repoOverviewSchema>;
