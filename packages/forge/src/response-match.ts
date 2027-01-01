import { createHash } from 'node:crypto';
import {
  CHECKS_LOGS_DEFAULT_BYTES,
  REPO_OVERVIEW_DEFAULT_LIMIT,
  WORKITEM_SEARCH_DEFAULT_LIMIT,
  contentDigest,
  isMutationRequest,
  mergeConditionSchema,
  mutationTarget,
  type ForgeMutationFailure,
  type ForgeMutationRequest,
  type ForgeMutationTarget,
  type ForgeRequest,
  type BodyStored,
  type ForgeResponse,
  type PluginMetadata,
  type SelectedCheck,
} from './operations';
import { sameRepo, type ForgeSubjectRef, type PrRef } from './identity';
import type { DispatchHosts } from './discovery';
import { normalizeHost } from './plugin-config';
import { httpsDefaultPortRemoteHost } from './remote-url';

type ForgeOp = ForgeRequest['op'];
type OpRequest<Op extends ForgeOp> = Extract<ForgeRequest, { op: Op }>;
type ForgeResult = Extract<ForgeResponse, { ok: true }>['result'];
type OpValue<Op extends ForgeOp> = Extract<ForgeResult, { op: Op }>['value'];
interface MatchContext {
  metadata: PluginMetadata;
  hosts: DispatchHosts;
}
type ResultMatcher<Op extends ForgeOp> = (
  request: OpRequest<Op>,
  value: OpValue<Op>,
  context: MatchContext
) => boolean;

type MutationOp = ForgeMutationRequest['op'];
type SubjectRecord = NonNullable<Extract<ForgeMutationFailure, { outcome: 'refused' }>['workitem']>;
type WorkitemEvidenceMatcher<Op extends MutationOp> = (
  request: OpRequest<Op>,
  workitem: SubjectRecord
) => boolean;

function sameRef(left: PrRef, right: PrRef): boolean {
  return sameRepo(left.repo, right.repo) && left.number === right.number;
}
function sameSubject(
  observed: { ref: PrRef; kind: ForgeSubjectRef['kind'] },
  subject: ForgeSubjectRef
): boolean {
  return observed.kind === subject.kind && sameRef(observed.ref, subject.ref);
}
function sameTarget(left: ForgeMutationTarget, right: ForgeMutationTarget): boolean {
  return 'repo' in left
    ? 'repo' in right && sameRef(left, right)
    : !('repo' in right) && sameRepo(left, right);
}

function sameCheck(left: SelectedCheck, right: SelectedCheck): boolean {
  return (
    left.unit.kind === right.unit.kind &&
    left.unit.id === right.unit.id &&
    left.unit.name === right.unit.name
  );
}
function newerAttempt(observed: SelectedCheck, selected: SelectedCheck): boolean {
  return (
    sameCheck(observed, selected) &&
    observed.rerun !== null &&
    selected.rerun !== null &&
    observed.rerun.id === selected.rerun.id &&
    observed.rerun.attempt > selected.rerun.attempt
  );
}

function matchesResolvedHost(
  request: ForgeRequest,
  observed: string,
  hosts: DispatchHosts
): boolean {
  const answer = normalizeHost(observed);
  if (answer === hosts.repository) return true;
  // Released resolvers normalize HTTPS :443 through WHATWG URL.host. An alias's answer is its
  // canonical host, which no default-port normalization of the remote's authority produces.
  return !hosts.aliased && answer === httpsDefaultPortHost(request);
}

/** The bare host an HTTPS remote on the default port names, or undefined for any other remote. */
function httpsDefaultPortHost(request: ForgeRequest): string | undefined {
  if (request.op !== 'resolve' || !request.remote) return undefined;
  return httpsDefaultPortRemoteHost(request.remote);
}

function matchesMergeEvidence(
  request: OpRequest<'pr.merge'>,
  evidence: ForgeMutationFailure
): boolean {
  return (
    evidence.merge?.method === request.method &&
    mergeConditionSchema.options.every(
      key => evidence.merge?.conditions[key] === request.conditions[key]
    ) &&
    // A merge time belongs only to a refusal that observed the pull request merged, so no
    // other failure can have a run record a merge the forge does not report.
    (evidence.merge.merged_at === undefined ||
      (evidence.outcome === 'refused' && evidence.observed?.state === 'merged'))
  );
}

function matchesRerunEvidence(
  request: OpRequest<'checks.rerun'>,
  evidence: ForgeMutationFailure
): boolean {
  return (
    evidence.rerun?.revision === request.revision &&
    evidence.rerun.requested.length === request.units.length &&
    evidence.rerun.requested.every(
      (selected, index) =>
        sameCheck(selected, request.units[index]) &&
        selected.rerun?.id === request.units[index].rerun?.id &&
        selected.rerun?.attempt === request.units[index].rerun?.attempt
    ) &&
    evidence.rerun.observed.every(observed =>
      request.units.some(selected => newerAttempt(observed, selected))
    )
  );
}

/** Evidence of the attempt itself, carried only by the operations that record one. */
function matchesAttemptEvidence(
  request: ForgeMutationRequest,
  evidence: ForgeMutationFailure
): boolean {
  if (request.op === 'pr.merge') return matchesMergeEvidence(request, evidence);
  if (request.op === 'checks.rerun') return matchesRerunEvidence(request, evidence);
  return true;
}

function matchesObservedEvidence(
  request: ForgeMutationRequest,
  evidence: ForgeMutationFailure
): boolean {
  if (!('observed' in evidence) || !evidence.observed) return true;
  return 'repo' in request
    ? sameRepo(evidence.observed.repo, request.repo)
    : sameRef(evidence.observed, 'subject' in request ? request.subject.ref : request.ref);
}

function issueByRef(request: { ref: PrRef }, workitem: SubjectRecord): boolean {
  return workitem.kind === 'issue' && sameRef(workitem.ref, request.ref);
}
function bySubject(request: { subject: ForgeSubjectRef }, workitem: SubjectRecord): boolean {
  return sameSubject(workitem, request.subject);
}

/** The operations whose failure may name a work item; any other operation's work item is foreign. */
const workitemEvidenceMatchers: { [Op in MutationOp]?: WorkitemEvidenceMatcher<Op> } = {
  'workitem.create': (request, workitem) =>
    workitem.kind === 'issue' && sameRepo(workitem.ref.repo, request.repo),
  'workitem.labels.set': issueByRef,
  'workitem.close': issueByRef,
  'workitem.edit-body': issueByRef,
  'workitem.assignee.add': issueByRef,
  'workitem.assignee.remove': issueByRef,
  'workitem.label.add': bySubject,
  'workitem.label.remove': bySubject,
  'workitem.comment.upsert': bySubject,
};

function matchesWorkitemEvidence(
  request: ForgeMutationRequest,
  evidence: ForgeMutationFailure
): boolean {
  if (!('workitem' in evidence) || !evidence.workitem) return true;
  // Keyed by the request's own op, the matcher takes that request; TypeScript cannot
  // correlate the table's members with the request union on its own.
  const matcher = workitemEvidenceMatchers[request.op] as
    | WorkitemEvidenceMatcher<MutationOp>
    | undefined;
  return matcher !== undefined && matcher(request, evidence.workitem);
}

function matchesLabelEvidence(
  request: ForgeMutationRequest,
  evidence: ForgeMutationFailure
): boolean {
  if (!('label' in evidence) || !evidence.label) return true;
  return request.op === 'repo.label.ensure' && evidence.label.name === request.name;
}

/**
 * A failed mutation must carry its own outcome evidence, and every piece of it
 * must describe the request that was sent.
 */
function matchesFailure(
  request: ForgeRequest,
  response: Extract<ForgeResponse, { ok: false }>
): boolean {
  if (!isMutationRequest(request)) return response.mutation === undefined;
  const evidence = response.mutation;
  if (evidence?.op !== request.op) return false;
  return (
    sameTarget(evidence.target, mutationTarget(request)) &&
    matchesAttemptEvidence(request, evidence) &&
    matchesObservedEvidence(request, evidence) &&
    matchesWorkitemEvidence(request, evidence) &&
    matchesLabelEvidence(request, evidence)
  );
}

function byRef(request: { ref: PrRef }, value: { ref: PrRef }): boolean {
  return sameRef(value.ref, request.ref);
}

function labelChange(
  request: OpRequest<'workitem.label.add' | 'workitem.label.remove'>,
  value: OpValue<'workitem.label.add' | 'workitem.label.remove'>
): boolean {
  return (
    sameTarget(value.target, request.subject.ref) &&
    sameSubject(value.workitem, request.subject) &&
    value.labels.includes(request.name) === (request.op === 'workitem.label.add')
  );
}

/** Logins are case-insensitive; the forge echoes the case it has registered. */
function hasLogin(logins: readonly string[], login: string): boolean {
  return logins.some(observed => observed.toLowerCase() === login.toLowerCase());
}

function assigneeChange(
  request: OpRequest<'workitem.assignee.add' | 'workitem.assignee.remove'>,
  value: OpValue<'workitem.assignee.add' | 'workitem.assignee.remove'>
): boolean {
  return (
    sameTarget(value.target, request.ref) &&
    sameRef(value.workitem.ref, request.ref) &&
    hasLogin(value.assignees, request.login) === (request.op === 'workitem.assignee.add')
  );
}

function draftChange(
  request: OpRequest<'pr.ready' | 'pr.draft'>,
  value: OpValue<'pr.ready' | 'pr.draft'>
): boolean {
  return (
    sameTarget(value.target, mutationTarget(request)) &&
    sameRef(value.pr, request.ref) &&
    value.pr.state === 'open' &&
    value.pr.is_draft === (request.op === 'pr.draft')
  );
}

function closeChange(request: OpRequest<'pr.close'>, value: OpValue<'pr.close'>): boolean {
  return (
    sameTarget(value.target, mutationTarget(request)) &&
    sameRef(value.pr, request.ref) &&
    value.pr.state === 'closed'
  );
}

function matchesPush(request: OpRequest<'pr.push'>, value: OpValue<'pr.push'>): boolean {
  return (
    sameTarget(value.target, request.ref) &&
    sameRef(value.pr, request.ref) &&
    value.pr.state === 'open' &&
    value.pr.head_revision === request.commit
  );
}

function matchesPrView(request: OpRequest<'pr.view'>, value: OpValue<'pr.view'>): boolean {
  const selector = request.selector;
  // Only a head selector may find nothing; an explicit number must resolve.
  if (!value) return selector.kind === 'head';
  if (selector.kind === 'number') return sameRef(value.pr, selector.ref);
  // A head selector asks for the branch's open pull request, never a closed one,
  // unless it asked for any state.
  return (
    (selector.state === 'any' || value.pr.state === 'open') &&
    sameRepo(value.pr.repo, selector.repo) &&
    value.pr.head === selector.head &&
    // Any repository may hold the head when none was named, a fork deleted since included.
    (selector.headRepo === undefined ||
      (value.pr.head_repo !== null && sameRepo(value.pr.head_repo, selector.headRepo))) &&
    (selector.base === undefined || value.pr.base === selector.base)
  );
}

function matchesMerge(
  request: OpRequest<'pr.merge'>,
  value: OpValue<'pr.merge'>,
  { metadata }: MatchContext
): boolean {
  const supported = metadata.mutationConditions?.['pr.merge'] ?? [];
  return (
    sameTarget(value.target, request.ref) &&
    sameRef(value.pr, request.ref) &&
    value.pr.state === 'merged' &&
    request.conditions.head !== undefined &&
    value.pr.head_revision === request.conditions.head &&
    value.method === request.method &&
    mergeConditionSchema.options.every(key => value.conditions[key] === request.conditions[key]) &&
    Object.keys(request.conditions).every(key =>
      value.enforcedConditions.some(condition => condition === key)
    ) &&
    value.enforcedConditions.every(key => supported.includes(key))
  );
}

function matchesSearch(
  request: OpRequest<'workitem.search'>,
  value: OpValue<'workitem.search'>
): boolean {
  const state = request.state ?? 'open';
  return (
    sameRepo(value.repo, request.repo) &&
    value.text === request.text &&
    value.items.length <= (request.limit ?? WORKITEM_SEARCH_DEFAULT_LIMIT) &&
    value.items.every(
      item =>
        sameRepo(item.ref.repo, request.repo) &&
        (request.kind === undefined || item.kind === request.kind) &&
        (state === 'any' || item.state === state)
    )
  );
}

function matchesOverview(
  request: OpRequest<'repo.overview'>,
  value: OpValue<'repo.overview'>
): boolean {
  const limit = request.limit ?? REPO_OVERVIEW_DEFAULT_LIMIT;
  const listed = (items: OpValue<'repo.overview'>['issues'], kind: 'issue' | 'pr'): boolean =>
    items === undefined ||
    (items.length <= limit &&
      items.every(
        item => item.kind === kind && item.state === 'open' && sameRepo(item.ref.repo, request.repo)
      ));
  return (
    sameRepo(value.repo, request.repo) &&
    value.since === request.since &&
    listed(value.pull_requests, 'pr') &&
    listed(value.issues, 'issue')
  );
}

/**
 * The commit a `checks.commit` answer reads must be the one asked for. Which commit of a
 * branch answers is the plugin's to say. A named branch is
 * echoed and carries its required set, so a plugin that ignores the branch form cannot
 * answer with a check set nothing can settle against.
 */
export function matchesCommitChecks(
  request: OpRequest<'checks.commit'>,
  value: OpValue<'checks.commit'>
): boolean {
  if (!sameRepo(value.repo, request.repo)) return false;
  switch (request.at.kind) {
    case 'revision':
      return value.revision === request.at.revision && value.branch === null;
    case 'default_branch':
      return value.branch !== null;
    case 'branch':
      return value.branch === request.at.name && value.required !== undefined;
  }
}

function matchesLogs(request: OpRequest<'checks.logs'>, value: OpValue<'checks.logs'>): boolean {
  return (
    sameRepo(value.repo, request.repo) &&
    sameCheck({ unit: value.unit, rerun: null }, { unit: request.unit, rerun: null }) &&
    (value.log.kind === 'none' ||
      Buffer.byteLength(value.log.text) <= (request.maxBytes ?? CHECKS_LOGS_DEFAULT_BYTES))
  );
}

/**
 * A create that names labels is answered `applied` only with every one of them on the item,
 * fresh or recovered. A recovery never adds them, so a recovered item without them is a
 * failure the plugin reports, not an applied answer.
 */
function createAnswersLabels(
  request: OpRequest<'workitem.create'>,
  value: OpValue<'workitem.create'>
): boolean {
  return (request.labels ?? []).every(name => value.labels?.includes(name));
}

/**
 * An upsert receipt proves it wrote the request's marked comment by `markerDigest`. A plugin
 * that predates the field proves it the way it always did: the stored body is exactly the
 * requested one, and that body begins with the marker. A receipt with neither proof could
 * name any comment on the item.
 */
function upsertProvesMarker(
  request: OpRequest<'comment.upsert' | 'workitem.comment.upsert'>,
  value: OpValue<'comment.upsert' | 'workitem.comment.upsert'>
): boolean {
  if (value.markerDigest !== undefined) return value.markerDigest === contentDigest(request.marker);
  return (
    value.comment.bodyDigest === contentDigest(request.body) &&
    request.body.split(/\r?\n/, 1)[0] === request.marker
  );
}

/** One matcher per operation: each checks a successful result against the request that asked for it. */
const resultMatchers: { [Op in ForgeOp]: ResultMatcher<Op> } = {
  resolve: (request, value, { metadata, hosts }) =>
    value.kind === 'none' ||
    // A resolved issue or pull request URL is only an answer when it names the subject.
    ((request.web !== true || value.subject !== undefined) &&
      matchesResolvedHost(request, value.repo.host, hosts) &&
      value.forge === metadata.forge &&
      value.plugin.name === metadata.name &&
      value.plugin.version === metadata.version),
  'pr.reviews': byRef,
  'pr.threads': byRef,
  'checks.state': (request, value) =>
    byRef(request, value) &&
    (request.revision === undefined || value.revision === request.revision),
  'checks.commit': matchesCommitChecks,
  'checks.logs': matchesLogs,
  'workitem.search': matchesSearch,
  'repo.overview': matchesOverview,
  'repo.identity': (request, value) => sameRepo(value.repo, request.repo),
  // A record may be in another repository of the fork network, which is on the same forge.
  'pr.of-commit': (request, value) =>
    sameRepo(value.repo, request.repo) &&
    value.commit === request.commit &&
    (value.kind === 'unknown_commit' ||
      value.pull_requests.every(
        pr => normalizeHost(pr.repo.host) === normalizeHost(request.repo.host)
      )),
  'pr.merge-state': byRef,
  'pr.head': (request, value) => sameRef(value.pr, request.ref),
  'pr.files': byRef,
  'repo.file': (request, value) =>
    sameRepo(value.repo, request.repo) &&
    value.path === request.path &&
    value.revision === request.revision,
  'workitem.comments': (request, value) => sameSubject(value.workitem, request.subject),
  'workitem.view': byRef,
  'pr.view': matchesPrView,
  'repo.labels.list': (request, value) => sameRepo(value.repo, request.repo),
  'workitem.list': (request, value) =>
    sameRepo(value.repo, request.repo) &&
    value.label === request.label &&
    value.items.every(item => item.state === 'open' && sameRepo(item.ref.repo, request.repo)),
  'workitem.label.added': (request, value) =>
    sameSubject(value.subject, request.subject) && value.name === request.name,
  'workitem.opened': (request, value) =>
    sameRepo(value.repo, request.repo) &&
    value.since === request.since &&
    value.items.every(
      item =>
        item.state === 'open' &&
        sameRepo(item.ref.repo, request.repo) &&
        Date.parse(item.createdAt) >= Date.parse(request.since)
    ),
  'workitem.create': (request, value) =>
    sameTarget(value.target, request.repo) &&
    sameRepo(value.workitem.ref.repo, request.repo) &&
    value.markerDigest === contentDigest(request.marker) &&
    (!value.changed ||
      (value.workitem.state === 'open' && value.titleDigest === contentDigest(request.title))) &&
    createAnswersLabels(request, value),
  'workitem.labels.set': (request, value) =>
    sameTarget(value.target, request.ref) &&
    sameRef(value.workitem.ref, request.ref) &&
    value.labels.length === request.labels.length &&
    request.labels.every(name => value.labels.includes(name)),
  'workitem.label.add': labelChange,
  'workitem.label.remove': labelChange,
  'workitem.assignee.add': assigneeChange,
  'workitem.assignee.remove': assigneeChange,
  'actor.self': (request, value) =>
    sameRepo(value.repo, request.repo) &&
    normalizeHost(value.actor.host) === normalizeHost(request.repo.host),
  'workitem.close': (request, value) =>
    sameTarget(value.target, request.ref) &&
    sameRef(value.workitem.ref, request.ref) &&
    value.workitem.state === 'closed' &&
    value.reason === request.reason,
  'repo.label.ensure': (request, value) =>
    sameTarget(value.target, request.repo) &&
    value.label.name === request.name &&
    (!value.changed ||
      (value.label.color === request.color &&
        value.label.descriptionDigest === contentDigest(request.description))),
  'pr.merge': matchesMerge,
  'checks.rerun': (request, value) =>
    sameTarget(value.target, request.ref) &&
    sameRef(value.ref, request.ref) &&
    value.revision === request.revision &&
    value.units.length === request.units.length &&
    request.units.every(selected => value.units.some(observed => newerAttempt(observed, selected))),
  'comment.upsert': (request, value) =>
    sameTarget(value.target, mutationTarget(request)) &&
    sameRef(value.comment.ref, request.ref) &&
    upsertProvesMarker(request, value),
  'workitem.comment.upsert': (request, value) =>
    sameTarget(value.target, request.subject.ref) &&
    sameSubject(value.workitem, request.subject) &&
    sameRef(value.comment.ref, request.subject.ref) &&
    upsertProvesMarker(request, value),
  'pr.create': (request, value) =>
    sameTarget(value.target, mutationTarget(request)) &&
    sameRepo(value.pr.repo, request.repo) &&
    value.pr.head_repo !== null &&
    sameRepo(value.pr.head_repo, request.headRepo) &&
    value.pr.head === request.head &&
    value.pr.base === request.base &&
    value.pr.head_revision === request.headRevision &&
    value.pr.is_draft === request.draft &&
    value.pr.state === 'open',
  'pr.edit': (request, value) =>
    sameTarget(value.target, mutationTarget(request)) &&
    sameRef(value.pr, request.ref) &&
    value.pr.head_revision === request.headRevision &&
    (request.title === undefined || value.titleDigest === contentDigest(request.title)),
  'pr.ready': draftChange,
  'pr.draft': draftChange,
  'pr.close': closeChange,
  'pr.push': matchesPush,
  'pr.thread.reply': (request, value) =>
    sameTarget(value.target, request.ref) &&
    value.thread === request.thread &&
    sameRef(value.comment.ref, request.ref),
  'pr.thread.resolve': (request, value) =>
    sameTarget(value.target, request.ref) && value.thread === request.thread && value.resolved,
  'pr.review.submit': (request, value) =>
    sameTarget(value.target, request.ref) &&
    sameRef(value.review.ref, request.ref) &&
    value.review.commit === request.commit &&
    value.review.key === request.key &&
    value.comments.length === request.comments.length &&
    request.comments.every(
      (comment, index) =>
        value.comments[index]?.path === comment.path && value.comments[index].line === comment.line
    ),
  'attachment.put': (request, value) => {
    const bytes = Buffer.from(request.content, 'base64');
    return (
      sameTarget(value.target, request.repo) &&
      value.attachment.contentType === request.contentType &&
      value.attachment.bytes === bytes.byteLength &&
      value.attachment.digest === createHash('sha256').update(bytes).digest('hex')
    );
  },
  'workitem.edit-body': (request, value) =>
    sameTarget(value.target, request.ref) && sameRef(value.workitem.ref, request.ref),
};

function matchesResult(request: ForgeRequest, result: ForgeResult, context: MatchContext): boolean {
  if (result.op !== request.op) return false;
  // The equal `op` pairs the request with its own result shape; TypeScript cannot
  // correlate the two unions, so the matcher is widened after that check.
  const matcher = resultMatchers[request.op] as ResultMatcher<ForgeOp>;
  return matcher(request, result.value, context);
}

/**
 * The result field a mismatched response failed on, when that one field explains it, so the
 * invalid-response error can name it. Only the field, never its value: plugin output may
 * carry anything. A labelled create from a plugin that predates `labels`, and an upsert from
 * one that predates the upsert `markerDigest` and stored the body differently, fail here.
 */
export function mismatchedResultField(
  request: ForgeRequest,
  response: ForgeResponse
): string | undefined {
  if (!response.ok) return undefined;
  const { result } = response;
  if (
    request.op === 'workitem.create' &&
    result.op === 'workitem.create' &&
    !createAnswersLabels(request, result.value)
  )
    return 'labels';
  if (
    (request.op === 'comment.upsert' || request.op === 'workitem.comment.upsert') &&
    (result.op === 'comment.upsert' || result.op === 'workitem.comment.upsert') &&
    result.op === request.op &&
    result.value.markerDigest === undefined &&
    !upsertProvesMarker(request, result.value)
  )
    return 'markerDigest';
  return undefined;
}

type BodyWriteOp =
  | 'workitem.create'
  | 'comment.upsert'
  | 'workitem.comment.upsert'
  | 'pr.edit'
  | 'pr.thread.reply'
  | 'workitem.edit-body';

/** Where each body write's receipt carries the digest of the body the forge stored. */
const storedBodyDigests: { [Op in BodyWriteOp]: (value: OpValue<Op>) => string } = {
  'workitem.create': value => value.bodyDigest,
  'comment.upsert': value => value.comment.bodyDigest,
  'workitem.comment.upsert': value => value.comment.bodyDigest,
  'pr.edit': value => value.bodyDigest,
  'pr.thread.reply': value => value.comment.bodyDigest,
  'workitem.edit-body': value => value.bodyDigest,
};

function isBodyWrite(op: ForgeOp): op is BodyWriteOp {
  return op in storedBodyDigests;
}

/**
 * Whether an applied body write stored the requested body, or the forge stored it
 * differently, such as by rewriting its Markdown. Undefined for anything else. The one place
 * a stored body is compared with the request: acceptance never depends on it, since a forge
 * may store a body other than the one it was given.
 */
export function storedBody(request: ForgeRequest, response: ForgeResponse): BodyStored | undefined {
  if (!response.ok || !('body' in request) || !isBodyWrite(request.op)) return undefined;
  // A pull request edit that names only a title writes no body.
  if (request.body === undefined) return undefined;
  const { result } = response;
  if (result.op !== request.op) return undefined;
  // The equal `op` pairs the result with its own digest reader, as in matchesResult.
  const digest = storedBodyDigests[request.op] as (value: ForgeResult['value']) => string;
  return digest(result.value) === contentDigest(request.body) ? 'as_requested' : 'differently';
}

/**
 * Whether a plugin's response answers the request that was sent.
 *
 * A mutation's applied result is checked against what was asked rather than
 * trusted: the plugin claims it read the write back, and this is where that claim
 * meets the request. A stored body may differ from the requested one; `storedBody`
 * reports that separately. A failed mutation must carry its own outcome evidence — a
 * plugin that omits it has not said whether anything was written, and the caller
 * gets `outcome_unknown` instead of a refusal it did not earn.
 */
export function matchesForgeOperationResponse(
  request: ForgeRequest,
  response: ForgeResponse,
  metadata: PluginMetadata,
  hosts: DispatchHosts
): boolean {
  if (!response.ok) return matchesFailure(request, response);
  return matchesResult(request, response.result, { metadata, hosts });
}
