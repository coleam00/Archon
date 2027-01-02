import { createHash } from 'node:crypto';
import { isoTime } from '@archon/provider-contract/iso-time';
import { z } from 'zod';
import { pluginNameSchema } from '@archon/paths/plugin-command';
import {
  checkChangedEventSchema,
  checksStateSchema,
  type CheckResult,
  type ChecksState,
  type SettledChecksResult,
} from './events';
import { gitObjectIdSchema, prRefSchema, repoRefSchema } from './identity';
import { parseRemoteUrl } from './remote-url';
import {
  BASE64_PATTERN,
  actorSelfRequestSchema,
  actorSelfSchema,
  mergeConditionSchema,
  prReviewsSchema,
  prThreadsSchema,
  reviewThreadCommentSchema,
  reviewThreadSchema,
  lifecycleReadRequestSchemas,
  lifecycleReadResultSchemas,
  mutationFailureSchema,
  mutationOperationSchema,
  mutationRequestSchemas,
  mutationResultSchemas,
  repoLabelsListRequestSchema,
  repoLabelsListSchema,
  prViewRequestSchema,
  prViewSchema,
  workItemLabelAddedRequestSchema,
  workItemLabelAddedSchema,
  workItemListRequestSchema,
  workItemListSchema,
  workItemOpenedRequestSchema,
  workItemOpenedSchema,
  workItemSearchItemSchema,
  workItemSearchRequestSchema,
  workItemSearchSchema,
  workItemViewRequestSchema,
  workItemViewSchema,
  workItemCommentsRequestSchema,
  workItemCommentsSchema,
  workItemCommentSchema,
  prMergeStateRequestSchema,
  prMergeStateSchema,
  prHeadRequestSchema,
  prHeadSchema,
  prFileSchema,
  prFilesRequestSchema,
  prFilesSchema,
  repoFileRequestSchema,
  repoFileSchema,
  type ForgeMutationRequest,
} from './lifecycle';
import {
  repoOverviewItemSchema,
  repoOverviewRequestSchema,
  repoOverviewSchema,
} from './repo-overview';
import { repoIdentityRequestSchema, repoIdentitySchema } from './repo-identity';
import { prOfCommitRequestSchema, prOfCommitSchema } from './commit-pull-requests';

export * from './lifecycle';
export * from './pr-view-capabilities';
export * from './repo-overview';
export * from './repo-identity';
export * from './commit-pull-requests';
export * from './pr-push';
export * from './checks';
import {
  checkLogSchema,
  checksLogsRequestSchema,
  checksLogsSchema,
  rerunGroupSchema,
} from './checks';

export { checksStateSchema, type ChecksState } from './events';

/**
 * How a concluded check's result gates. `action_required` waits on a maintainer's
 * approval, so it is gated rather than red; `stale` and `startup_failure` are
 * terminal and never green. Plugins classify through this table so they agree.
 */
export const concludedCheckStates = {
  success: 'green',
  neutral: 'green',
  skipped: 'green',
  action_required: 'gated',
  failure: 'red',
  cancelled: 'red',
  timed_out: 'red',
  stale: 'red',
  startup_failure: 'red',
  unknown: 'unknown',
} as const satisfies Record<CheckResult, Exclude<ChecksState, 'none' | 'pending'>>;
export const checkObservationSchema = checkChangedEventSchema
  .pick({
    unit: true,
    nativeState: true,
    phase: true,
    nativeResult: true,
    result: true,
  })
  .extend({
    state: checksStateSchema.exclude(['none']),
    rerun: rerunGroupSchema.nullable().optional(),
  });
export type CheckObservation = z.infer<typeof checkObservationSchema>;
export const checksSummarySchema = z.object({
  state: checksStateSchema,
  counts: z.object({
    total: z.number().int().nonnegative(),
    green: z.number().int().nonnegative(),
    red: z.number().int().nonnegative(),
    pending: z.number().int().nonnegative(),
    gated: z.number().int().nonnegative(),
    unknown: z.number().int().nonnegative(),
  }),
});
const checkSetSchema = z
  .object({ units: z.array(checkObservationSchema), summary: checksSummarySchema })
  .superRefine((value, ctx) => {
    const expected = summarizeChecks(value.units);
    if (
      value.summary.state !== expected.state ||
      Object.entries(expected.counts).some(
        ([key, count]) => value.summary.counts[key as keyof typeof expected.counts] !== count
      )
    ) {
      ctx.addIssue({
        code: 'custom',
        message: 'Check summary must match enumerated units',
        path: ['summary'],
      });
    }
  });
export const checksObservationSchema = checkSetSchema.safeExtend({
  ref: prRefSchema,
  revision: gitObjectIdSchema,
  required: checkSetSchema.nullable(),
  /**
   * Why `required` is unknown, when the plugin could not read the base branch's policy.
   * Without it a wait that can never settle reads like one still pending.
   */
  requiredUnknownReason: z.string().min(1).nullable().optional(),
  approvalPending: z.boolean().nullable().optional(),
  /**
   * Whether a CI run on the commit has not finished or waits for approval to run, perhaps
   * with no check reported yet. Absent when the plugin does not say.
   */
  runsPending: z.boolean().nullable().optional(),
});
export type ChecksObservation = z.infer<typeof checksObservationSchema>;
/**
 * Checks on one commit. `revision` is the commit read: the one asked for, the head of the
 * branch named by `at`, or with `sinceCommit` the commit of that branch that decides. `branch` names that branch (the default branch or the named
 * one), and is null when a revision was asked for.
 */
export const commitChecksObservationSchema = checkSetSchema.safeExtend({
  repo: repoRefSchema,
  branch: z.string().min(1).nullable(),
  revision: gitObjectIdSchema,
  /**
   * Present only when a named branch was read: the checks that branch requires, or null
   * when its policy could not be read. As on `checksObservationSchema`.
   */
  required: checkSetSchema.nullable().optional(),
  /** As on `checksObservationSchema`. */
  requiredUnknownReason: z.string().min(1).nullable().optional(),
  approvalPending: z.boolean().nullable().optional(),
  /** As on `checksObservationSchema`. */
  runsPending: z.boolean().nullable().optional(),
  /**
   * Present only when a named branch was read: whether the newest run of some workflow on the
   * commit was cancelled, by hand or by a newer push. Such a run says nothing about the
   * branch, neither red nor green, so its checks are left out of `units` and this says that
   * they are missing. A pull request has no such fact: there a cancelled check is red.
   */
  runsCancelled: z.boolean().nullable().optional(),
});
export type CommitChecksObservation = z.infer<typeof commitChecksObservationSchema>;
export type PrReviewsObservation = z.infer<typeof prReviewsSchema>;
export type WorkItemList = z.infer<typeof workItemListSchema>;
export type WorkItemLabelAdded = z.infer<typeof workItemLabelAddedSchema>;
export type WorkItemOpened = z.infer<typeof workItemOpenedSchema>;
/** The refusals a plugin can state its own remedy for. */
const pluginRemedyKinds = ['unsupported_op', 'no_credential'] as const;
type PluginRemedyKind = (typeof pluginRemedyKinds)[number];
/**
 * The `forge check` refusals the operator fixes, answered with a remedy unless the message
 * already holds the next step. A run refused at start reports these kinds as they are; any
 * other failure is the check's own. `authorization` and `not_found` come from the check's
 * read of the repository.
 */
export const forgeAccessRefusalKinds = [
  'no_plugin_for_host',
  ...pluginRemedyKinds,
  'authorization',
  'not_found',
] as const;
export type ForgeAccessRefusalKind = (typeof forgeAccessRefusalKinds)[number];
export function isForgeAccessRefusalKind(kind: string): kind is ForgeAccessRefusalKind {
  return (forgeAccessRefusalKinds as readonly string[]).includes(kind);
}
export const pluginIdentitySchema = z.object({
  name: pluginNameSchema,
  version: z.string().min(1),
});
/** The most base64 characters a plugin's `display.icon` holds. */
export const PLUGIN_ICON_MAX_CHARS = 16 * 1024;
/**
 * A declared remote alias key: the plain `host[:port]` authority dispatch looks up. A URL,
 * a path or userinfo is never an extracted authority, so a plugin that declared one would
 * handshake successfully and then resolve nothing, with nothing naming the bad declaration.
 * Dispatch looks up a remote's canonical `host[:port]`, so a key must already be canonical:
 * a declared `:0443`, which the lookup asks for as `:443`, is refused, and so is an authority
 * that is not valid in a URL.
 */
const remoteAliasKeySchema = z
  .string()
  .min(1)
  .refine(key => {
    if (/[\s/?#@\\]/.test(key)) return false;
    try {
      return parseRemoteUrl(`https://${key}`).host === key.toLowerCase();
    } catch {
      return false;
    }
  }, 'remote alias key must be a plain host[:port]');
export const pluginMetadataSchema = pluginIdentitySchema.extend({
  mutationConditions: z.object({ 'pr.merge': z.array(mergeConditionSchema).optional() }).optional(),
  protocol: z.literal(1),
  forge: z.string().min(1),
  hosts: z.array(z.string().min(1)),
  remoteAliases: z.record(remoteAliasKeySchema, z.string().min(1)).optional(),
  capabilities: z.array(z.string().min(1)),
  token_env: z.array(z.string().min(1)).default([]),
  // The operator's next step when `forge check` refuses for this plugin, or an operation is
  // refused as `no_credential`; forge supplies generic text for a plugin that states none.
  remedies: z
    .object({
      unsupported_op: z.string().min(1),
      no_credential: z.string().min(1),
    } satisfies Record<PluginRemedyKind, z.ZodString>)
    .partial()
    .optional(),
  // How a host presents the forge: its product name, and a base64-encoded SVG a host
  // draws as a one-colour mask. A host labels a plugin that states none with `forge`.
  display: z
    .object({
      name: z.string().min(1),
      icon: z
        .string()
        .min(1)
        .max(PLUGIN_ICON_MAX_CHARS)
        .regex(BASE64_PATTERN, 'icon must be base64')
        .optional(),
    })
    .optional(),
});
export type PluginMetadata = z.infer<typeof pluginMetadataSchema>;
/**
 * The capability a plugin advertises when `resolve` with `web: true` reads the
 * forge's web URL of an issue or a pull request. URL shapes belong to the forge, so a
 * caller never parses one. An older plugin would answer for the repository alone, or
 * not at all, so the host refuses the request without it.
 */
export const RESOLVE_SUBJECT = 'resolve:subject';
export const resolveResultSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('none'), forge: z.literal('none') }),
  z.object({
    kind: z.literal('resolved'),
    forge: z.string().min(1),
    repo: repoRefSchema,
    plugin: pluginIdentitySchema,
    // The issue or pull request the URL names, in `repo`: only on a `web` request, and
    // required there; the host refuses a resolved `web` answer without it.
    subject: z
      .object({ kind: z.enum(['issue', 'pr']), number: z.number().int().positive() })
      .optional(),
  }),
]);
export const resolveRequestSchema = z.object({
  operationId: z.string().min(1),
  op: z.literal('resolve'),
  // A git remote URL, or with `web` the forge's web URL of an issue or a pull request.
  remote: z.string().nullable(),
  web: z.literal(true).optional(),
});
export const checksRequestSchema = z.object({
  operationId: z.string().min(1),
  op: z.literal('checks.state'),
  ref: prRefSchema,
  /**
   * Read the checks at this commit instead of the pull request's head; the pull request
   * still names the base whose required checks apply.
   */
  revision: gitObjectIdSchema.optional(),
});
export const checksCommitRequestSchema = z.object({
  operationId: z.string().min(1),
  op: z.literal('checks.commit'),
  repo: repoRefSchema,
  at: z.discriminatedUnion('kind', [
    z.object({ kind: z.literal('revision'), revision: gitObjectIdSchema }),
    z.object({ kind: z.literal('default_branch') }),
    /**
     * The head of the branch `name`, a short name such as `dev`, not `refs/heads/dev`. Its
     * checks are the ones pushes to this branch ran: a check of a CI run another trigger
     * started on the same commit, such as a hand dispatch, a schedule or a push to another
     * branch at the same commit, is not the branch's state and is left out, as is that run's
     * pending state. A check nothing says the trigger of (another app's check, a commit
     * status) counts. A cancelled run's checks are left out too, and `runsCancelled` says so.
     */
    z
      .object({
        kind: z.literal('branch'),
        name: z.string().min(1),
        /**
         * Answer for the newest pushed commit whose checks decide the branch, from this commit
         * (a full id) to the head, instead of for the head; for the head when none decides.
         * A commit decides when its checks have settled or one of them is red, so a pending or
         * cancelled commit leaves the answer to the one before it. A plugin must declare it
         * supports this with `CHECKS_COMMIT_SINCE`.
         */
        sinceCommit: gitObjectIdSchema.optional(),
        /** With `sinceCommit`: only the checks of these names say whether a commit decides. */
        checks: z.array(z.string().min(1)).min(1).optional(),
      })
      .refine(at => at.checks === undefined || at.sinceCommit !== undefined, {
        message: 'checks needs sinceCommit: it chooses among the commits since that one',
        path: ['checks'],
      }),
  ]),
});
/**
 * The capability a plugin advertises when it answers `checks.commit` at a branch with
 * `sinceCommit`. An older plugin would ignore the field and answer for the head, so the host
 * refuses the request without it.
 */
export const CHECKS_COMMIT_SINCE = 'checks.commit:since';
export const forgeRequestSchema = z.discriminatedUnion('op', [
  resolveRequestSchema,
  checksRequestSchema,
  checksCommitRequestSchema,
  checksLogsRequestSchema,
  ...lifecycleReadRequestSchemas,
  repoOverviewRequestSchema,
  repoIdentityRequestSchema,
  prOfCommitRequestSchema,
  ...mutationRequestSchemas,
]);
export type ForgeRequest = z.infer<typeof forgeRequestSchema>;
/**
 * The failures that say nothing about the request itself: the forge did not answer or
 * answered that it is failing (`unavailable`), or it is limiting the caller
 * (`rate_limited`). The host repeats a read that fails `unavailable`, and waits out a
 * `rate_limited` refusal only for a run-owned call (`dispatchForge`'s `onLimitWait`). A
 * plugin sets them from a status, a documented header or an error code, never from
 * message text.
 */
export const temporaryErrorKinds = ['unavailable', 'rate_limited'] as const;
export const forgeErrorSchema = z.object({
  kind: z.enum([
    ...temporaryErrorKinds,
    ...forgeAccessRefusalKinds,
    'conflict',
    'forge_error',
    'invalid_request',
    'invalid_response',
    'duplicate_host',
    'process_failed',
    'timeout',
    // Why a pull request's head cannot take a `pr.push`.
    'maintainer_edits_disabled',
    'organization_fork',
    'head_moved',
    'head_branch_deleted',
  ]),
  message: z.string().min(1),
  status: z.number().int().optional(),
  exitCode: z.number().int().nullable().optional(),
  /**
   * When a `rate_limited` limit ends, as the forge reported it. Absent when it reported
   * none. Readers act on it only with `kind: 'rate_limited'`.
   */
  retryAt: isoTime({ offset: true }).optional(),
});
export type ForgeError = z.infer<typeof forgeErrorSchema>;
const responseBase = z.object({ operationId: z.string().min(1) });
export const forgeResponseSchema = z.discriminatedUnion('ok', [
  responseBase.extend({
    ok: z.literal(true),
    result: z.discriminatedUnion('op', [
      z.object({ op: z.literal('resolve'), value: resolveResultSchema }),
      z.object({ op: z.literal('checks.state'), value: checksObservationSchema }),
      z.object({ op: z.literal('checks.commit'), value: commitChecksObservationSchema }),
      z.object({ op: checksLogsRequestSchema.shape.op, value: checksLogsSchema }),
      ...lifecycleReadResultSchemas,
      z.object({ op: repoOverviewRequestSchema.shape.op, value: repoOverviewSchema }),
      z.object({ op: repoIdentityRequestSchema.shape.op, value: repoIdentitySchema }),
      z.object({ op: prOfCommitRequestSchema.shape.op, value: prOfCommitSchema }),
      ...mutationResultSchemas,
    ]),
  }),
  responseBase.extend({
    ok: z.literal(false),
    error: forgeErrorSchema,
    // A failed mutation owes the caller which of the three failure outcomes it was.
    mutation: mutationFailureSchema.optional(),
  }),
]);
export type ForgeResponse = z.infer<typeof forgeResponseSchema>;

export function isMutationRequest(request: ForgeRequest): request is ForgeMutationRequest {
  return mutationOperationSchema.safeParse(request.op).success;
}

export function contentDigest(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

/**
 * The audit projection of a response.
 *
 * Audit records keep identity and content digests, never authored text: a title
 * and body read from the forge would otherwise land in the run's durable event
 * log. Mutation results already carry only identity and digests.
 */
const contentAuditSchema = z.object({
  digest: z.string().min(1),
  bytes: z.number().int().nonnegative(),
});
const overviewItemAuditSchema = repoOverviewItemSchema
  .omit({ title: true })
  .extend({ content: contentAuditSchema });
const auditResponseSchema = z.discriminatedUnion('ok', [
  responseBase.extend({
    ok: z.literal(true),
    result: z.discriminatedUnion('op', [
      z.object({ op: resolveRequestSchema.shape.op, value: resolveResultSchema }),
      z.object({ op: checksRequestSchema.shape.op, value: checksObservationSchema }),
      z.object({ op: checksCommitRequestSchema.shape.op, value: commitChecksObservationSchema }),
      z.object({ op: prMergeStateRequestSchema.shape.op, value: prMergeStateSchema }),
      z.object({ op: prHeadRequestSchema.shape.op, value: prHeadSchema }),
      z.object({
        op: workItemCommentsRequestSchema.shape.op,
        value: workItemCommentsSchema.extend({
          comments: z.array(
            workItemCommentSchema.omit({ body: true }).extend({ content: contentAuditSchema })
          ),
        }),
      }),
      z.object({
        op: workItemViewRequestSchema.shape.op,
        value: workItemViewSchema
          .omit({ title: true, body: true })
          .extend({ content: contentAuditSchema }),
      }),
      z.object({
        op: prViewRequestSchema.shape.op,
        value: prViewSchema
          .omit({ title: true, body: true })
          .extend({ content: contentAuditSchema })
          .nullable(),
      }),
      z.object({ op: repoLabelsListRequestSchema.shape.op, value: repoLabelsListSchema }),
      z.object({ op: workItemListRequestSchema.shape.op, value: workItemListSchema }),
      z.object({
        op: workItemLabelAddedRequestSchema.shape.op,
        value: workItemLabelAddedSchema,
      }),
      z.object({ op: workItemOpenedRequestSchema.shape.op, value: workItemOpenedSchema }),
      z.object({ op: actorSelfRequestSchema.shape.op, value: actorSelfSchema }),
      z.object({ op: repoIdentityRequestSchema.shape.op, value: repoIdentitySchema }),
      z.object({ op: prOfCommitRequestSchema.shape.op, value: prOfCommitSchema }),
      z.object({
        op: repoOverviewRequestSchema.shape.op,
        value: repoOverviewSchema.omit({ description: true }).extend({
          description: contentAuditSchema.nullable().optional(),
          pull_requests: z.array(overviewItemAuditSchema).optional(),
          issues: z.array(overviewItemAuditSchema).optional(),
        }),
      }),
      z.object({
        op: workItemSearchRequestSchema.shape.op,
        value: workItemSearchSchema.omit({ text: true }).extend({
          query: contentAuditSchema,
          items: z.array(
            workItemSearchItemSchema.omit({ title: true }).extend({ content: contentAuditSchema })
          ),
        }),
      }),
      z.object({
        op: checksLogsRequestSchema.shape.op,
        value: checksLogsSchema.extend({
          log: z.discriminatedUnion('kind', [
            checkLogSchema.options[0].omit({ text: true }).extend({ content: contentAuditSchema }),
            checkLogSchema.options[1],
          ]),
        }),
      }),
      z.object({
        op: prFilesRequestSchema.shape.op,
        value: prFilesSchema.extend({
          files: z.array(
            prFileSchema.omit({ patch: true }).extend({ patch: contentAuditSchema.nullable() })
          ),
        }),
      }),
      z.object({
        op: repoFileRequestSchema.shape.op,
        value: repoFileSchema.omit({ text: true }).extend({ content: contentAuditSchema }),
      }),
      z.object({
        op: z.literal('pr.reviews'),
        value: prReviewsSchema.extend({
          items: z.array(
            prReviewsSchema.shape.items.element
              .omit({ body: true })
              .extend({ content: contentAuditSchema })
          ),
        }),
      }),
      z.object({
        op: z.literal('pr.threads'),
        value: prThreadsSchema.extend({
          threads: z.array(
            reviewThreadSchema.extend({
              comments: z.array(
                reviewThreadCommentSchema
                  .omit({ body: true })
                  .extend({ content: contentAuditSchema })
              ),
            })
          ),
        }),
      }),
      ...mutationResultSchemas,
    ]),
  }),
  forgeResponseSchema.options[1],
]);
export type ForgeAuditResponse = z.infer<typeof auditResponseSchema>;

function bodyAudit(body: string): z.infer<typeof contentAuditSchema> {
  return { digest: contentDigest(body), bytes: Buffer.byteLength(body) };
}

type ForgeResult = Extract<ForgeResponse, { ok: true }>['result'];
type ForgeAuditResult = Extract<ForgeAuditResponse, { ok: true }>['result'];

/** A search's words, a title, a repository's description and a check's log are authored text: digests only. */
function searchAudit(result: Extract<ForgeResult, { op: 'workitem.search' }>): ForgeAuditResult {
  const { text, ...facts } = result.value;
  return {
    op: result.op,
    value: {
      ...facts,
      query: bodyAudit(text),
      items: facts.items.map(({ title, ...item }) => ({ ...item, content: bodyAudit(title) })),
    },
  };
}
function overviewAudit(result: Extract<ForgeResult, { op: 'repo.overview' }>): ForgeAuditResult {
  const { description, pull_requests, issues, ...facts } = result.value;
  const items = (list: typeof issues) =>
    list?.map(({ title, ...item }) => ({ ...item, content: bodyAudit(title) }));
  return {
    op: result.op,
    value: {
      ...facts,
      ...(description === undefined
        ? {}
        : { description: description === null ? null : bodyAudit(description) }),
      ...(pull_requests ? { pull_requests: items(pull_requests) } : {}),
      ...(issues ? { issues: items(issues) } : {}),
    },
  };
}
function logAudit(result: Extract<ForgeResult, { op: 'checks.logs' }>): ForgeAuditResult {
  const log = result.value.log;
  if (log.kind === 'none') return { op: result.op, value: { ...result.value, log } };
  const { text, ...facts } = log;
  return {
    op: result.op,
    value: { ...result.value, log: { ...facts, content: bodyAudit(text) } },
  };
}

export function forgeAuditResponse(response: ForgeResponse): ForgeAuditResponse {
  if (!response.ok) return response;
  const result = response.result;
  if (result.op === 'workitem.search') return { ...response, result: searchAudit(result) };
  if (result.op === 'repo.overview') return { ...response, result: overviewAudit(result) };
  if (result.op === 'checks.logs') return { ...response, result: logAudit(result) };
  if (result.op === 'pr.reviews')
    return {
      ...response,
      result: {
        op: result.op,
        value: {
          ...result.value,
          items: result.value.items.map(({ body, ...facts }) => ({
            ...facts,
            content: bodyAudit(body),
          })),
        },
      },
    };
  if (result.op === 'pr.files')
    return {
      ...response,
      result: {
        op: result.op,
        value: {
          ...result.value,
          files: result.value.files.map(({ patch, ...facts }) => ({
            ...facts,
            patch: patch === null ? null : bodyAudit(patch),
          })),
        },
      },
    };
  if (result.op === 'repo.file') {
    const { text, ...facts } = result.value;
    return {
      ...response,
      result: { op: result.op, value: { ...facts, content: bodyAudit(text) } },
    };
  }
  if (result.op === 'workitem.comments')
    return {
      ...response,
      result: {
        op: result.op,
        value: {
          ...result.value,
          comments: result.value.comments.map(({ body, ...facts }) => ({
            ...facts,
            content: bodyAudit(body),
          })),
        },
      },
    };
  if (result.op === 'pr.threads')
    return {
      ...response,
      result: {
        op: result.op,
        value: {
          ...result.value,
          threads: result.value.threads.map(thread => ({
            ...thread,
            comments: thread.comments.map(({ body, ...facts }) => ({
              ...facts,
              content: bodyAudit(body),
            })),
          })),
        },
      },
    };
  if (result.op !== 'workitem.view' && result.op !== 'pr.view') return { ...response, result };
  if (result.value === null) return { ...response, result: { op: 'pr.view', value: null } };
  const { title, body, ...facts } = result.value;
  const source = JSON.stringify({ title, body });
  return auditResponseSchema.parse({
    ...response,
    result: {
      op: result.op,
      value: {
        ...facts,
        content: { digest: contentDigest(source), bytes: Buffer.byteLength(source) },
      },
    },
  });
}
/**
 * The host's verdict on a body write that was applied: whether the body the forge stored, by
 * the receipt's `bodyDigest`, is the requested one (with its secrets masked), or the forge stored it differently (it
 * rewrote the Markdown, or the item was edited since a recovered create).
 */
export const bodyStoredSchema = z.enum(['as_requested', 'differently']);
export type BodyStored = z.infer<typeof bodyStoredSchema>;
/** Says that a write's text held a secret, never which one; absent when it held none. */
export const textMaskedSchema = z.literal(true);
export const forgeOperationAuditSchema = z.object({
  operationId: z.string().min(1),
  operation: z.enum(forgeRequestSchema.options.map(schema => schema.shape.op.value)),
  target: z.union([prRefSchema, repoRefSchema]).nullable(),
  plugin: pluginIdentitySchema.nullable(),
  result: auditResponseSchema,
  // How many times the host repeated a read that failed temporarily before `result`.
  retries: z.number().int().nonnegative(),
  durationMs: z.number().nonnegative(),
  // Set for an applied body write only; a digest comparison, never the body.
  bodyStored: bodyStoredSchema.optional(),
  // Set when a secret in a write's text was replaced before the plugin got the request.
  textMasked: textMaskedSchema.optional(),
  // Set on a refused attempt the host waits out; it resends the same operation at `until`
  // unless a signal ends the wait first, when the refusal is the call's answer.
  limitWait: z.object({ until: isoTime({ offset: true }) }).optional(),
});

export function summarizeChecks(
  units: readonly CheckObservation[]
): z.infer<typeof checksSummarySchema> {
  const counts = { total: units.length, green: 0, red: 0, pending: 0, gated: 0, unknown: 0 };
  for (const unit of units) counts[unit.state]++;
  const state =
    (['red', 'gated', 'unknown', 'pending', 'green'] as const).find(value => counts[value] > 0) ??
    'none';
  return { state, counts };
}

/**
 * What a pull request's or a branch head's checks came to, or null while they have not
 * settled: while a check is pending, a check the base or branch requires has not reported
 * (a pending unit in `required`), or a CI run has not finished or waits for approval to run
 * (it may have reported no check yet), or was cancelled on a branch (`runsCancelled`), where its
 * checks are missing and the next finished run decides. A plugin that did not establish the required set (`required` null or absent) or
 * whether runs are pending gives no evidence of settling, so nothing settles. The pending
 * count decides, not the state: the state is red as soon as one check fails, while others
 * still run. No checks at all is not settled either: right after a push none may be
 * registered yet. A check that concluded asking for an action has finished; it settles as
 * gated.
 */
export function settledChecks(set: {
  summary: z.infer<typeof checksSummarySchema>;
  required?: { summary: z.infer<typeof checksSummarySchema> } | null;
  runsPending?: boolean | null;
  runsCancelled?: boolean | null;
}): SettledChecksResult | null {
  const { state, counts } = set.summary;
  if (set.runsCancelled === true) return null;
  if (counts.pending > 0 || set.runsPending !== false) return null;
  if (!set.required || set.required.summary.counts.pending > 0) return null;
  if (state === 'none' || state === 'pending') return null;
  return state;
}

/**
 * Whether the checks on one commit of a branch say what the branch is: they have settled, or
 * one is red, which the checks still to come cannot change.
 */
export function decidesBranch(set: Parameters<typeof settledChecks>[0]): boolean {
  return set.summary.counts.red > 0 || settledChecks(set) !== null;
}
