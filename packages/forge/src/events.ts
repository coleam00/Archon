import { isoTime } from '@archon/provider-contract/iso-time';
import { z } from 'zod';
import {
  forgeSubjectRefSchema,
  gitObjectIdSchema,
  prRefSchema,
  repoRefSchema,
  sourceActorSchema,
  workItemRefSchema,
} from './identity';

export const issueLifecycleEventSchema = z.object({
  kind: z.literal('issue.lifecycle'),
  action: z.enum(['opened', 'edited', 'closed', 'reopened']),
  issue: workItemRefSchema,
  state: z.enum(['open', 'closed']).nullable(),
});

const revisionSchema = z.object({
  objectId: gitObjectIdSchema,
  branch: z.string().min(1).nullable(),
});

export const prLifecycleEventSchema = z.object({
  kind: z.literal('pr.lifecycle'),
  action: z.enum([
    'opened',
    'edited',
    'head_updated',
    'ready',
    'drafted',
    'closed',
    'reopened',
    'merged',
  ]),
  pr: prRefSchema,
  state: z.enum(['open', 'closed']).nullable(),
  draft: z.boolean().nullable(),
  head: revisionSchema.nullable(),
  base: revisionSchema.nullable(),
});

export const labelChangedEventSchema = z.object({
  kind: z.literal('label.changed'),
  action: z.enum(['added', 'removed']),
  subject: forgeSubjectRefSchema,
  label: z.object({ name: z.string().min(1), id: z.string().min(1).nullable() }),
  // Who added or removed the label; null when the forge did not say.
  actor: sourceActorSchema.nullable(),
});

/** A comment posted on an issue or pull request. Its text stays on the forge. */
export const commentChangedEventSchema = z.object({
  kind: z.literal('comment.changed'),
  action: z.enum(['created']),
  subject: forgeSubjectRefSchema,
  comment: z.object({ id: z.string().min(1), author: sourceActorSchema.nullable() }),
});

export const reviewStateSchema = z.enum([
  'approved',
  'changes_requested',
  'commented',
  'dismissed',
  'unknown',
]);
export type ReviewState = z.infer<typeof reviewStateSchema>;

/**
 * A review submitted on a pull request, or dismissed. `commit` is the commit the review
 * was made on, null when the forge does not say. Its body stays on the forge.
 */
export const reviewChangedEventSchema = z.object({
  kind: z.literal('review.changed'),
  action: z.enum(['submitted', 'dismissed']),
  pr: prRefSchema,
  review: z.object({
    id: z.string().min(1),
    state: reviewStateSchema,
    nativeState: z.string().min(1),
    commit: gitObjectIdSchema.nullable(),
    author: sourceActorSchema.nullable(),
  }),
});

export const checkResultSchema = z.enum([
  'success',
  'failure',
  'neutral',
  'cancelled',
  'skipped',
  'timed_out',
  'action_required',
  'stale',
  'startup_failure',
  'unknown',
]);
export type CheckResult = z.infer<typeof checkResultSchema>;

export const checkChangedEventSchema = z.object({
  kind: z.literal('check.changed'),
  action: z.literal('changed'),
  repo: repoRefSchema,
  revision: gitObjectIdSchema,
  unit: z.object({
    kind: z.enum(['check', 'commit_status']),
    id: z.string().min(1),
    name: z.string().min(1),
  }),
  nativeState: z.string().min(1),
  phase: z.enum(['pending', 'running', 'completed', 'unknown']),
  nativeResult: z.string().min(1).nullable(),
  result: checkResultSchema.nullable(),
  pullRequests: z.array(prRefSchema),
});

/** The combined state of a set of checks, as `summarizeChecks` reports it. */
export const checksStateSchema = z.enum(['none', 'pending', 'green', 'red', 'gated', 'unknown']);
export type ChecksState = z.infer<typeof checksStateSchema>;

/** What a pull request's checks came to once none is still pending; see `settledChecks`. */
export const settledChecksResultSchema = checksStateSchema.exclude(['none', 'pending']);
export type SettledChecksResult = z.infer<typeof settledChecksResultSchema>;

/**
 * The checks at `revision`, a commit of the pull request `pr`, have settled: none is still
 * pending, the checks its base requires included. No forge sends this; a source builds it
 * from a read of the pull request's checks, so it is observed, never received.
 */
export const checksSettledEventSchema = z.object({
  kind: z.literal('checks.settled'),
  action: z.literal('settled'),
  pr: prRefSchema,
  revision: gitObjectIdSchema,
  result: settledChecksResultSchema,
});

/**
 * The checks that say what `branch` is have settled: none is still pending, the checks the
 * branch requires included, counting only the checks the branch's pushes ran. `revision` is
 * the commit they ran on: the head that was read, or, for a wait that counts from a commit,
 * the newest commit since that one whose checks decide, which may not be the head. No forge
 * sends this; a source builds it from a read of the branch for a wait about it, so it is
 * observed, never received. Such a wait waits for green, so a source may deliver only green.
 * It names no subject.
 */
export const branchChecksSettledEventSchema = z.object({
  kind: z.literal('branch.checks.settled'),
  action: z.literal('settled'),
  repo: repoRefSchema,
  branch: z.string().min(1),
  revision: gitObjectIdSchema,
  result: settledChecksResultSchema,
});

/**
 * Whether no forge sends events of `kind`: a source builds them from what it reads, so only
 * a source that observes delivers them.
 */
export function isObservedOnlyEvent(kind: string): boolean {
  return (
    kind === checksSettledEventSchema.shape.kind.value ||
    kind === branchChecksSettledEventSchema.shape.kind.value
  );
}

export const forgeEventSchema = z.discriminatedUnion('kind', [
  issueLifecycleEventSchema,
  prLifecycleEventSchema,
  labelChangedEventSchema,
  commentChangedEventSchema,
  reviewChangedEventSchema,
  checkChangedEventSchema,
  checksSettledEventSchema,
  branchChecksSettledEventSchema,
]);
export type ForgeEvent = z.infer<typeof forgeEventSchema>;

export const forgeEventEnvelopeSchema = z.object({
  schemaVersion: z.literal(1),
  sourceInstanceId: z.string().min(1),
  deliveryId: z.string().min(1).nullable(),
  contentDigest: z.string().min(1),
  receivedAt: isoTime({ offset: true }),
  occurredAt: isoTime({ offset: true }).nullable(),
  sourceActor: sourceActorSchema.nullable().optional(),
  event: forgeEventSchema,
});
export type ForgeEventEnvelope = z.infer<typeof forgeEventEnvelopeSchema>;
