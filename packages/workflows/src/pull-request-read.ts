/**
 * How a pull request is read from its forge: which pull request a URL names (`resolve`), what
 * the forge shows of it (`pr.view`), and the facts of its merge. Every reader asks through here,
 * each over its own way to the forge (`AskForge`): a run's end through `archon forge`
 * (`observeItemMerge`), and a host through dispatch (`changeMergeState` and
 * `pull-request-reader` in `@archon/adapters`). A failure keeps the forge's own kind and message; no message is matched.
 */
import type { CliForgeResponse, ForgeRequest, PrRef } from '@archon/forge';
import type { ForgeMergeFacts } from './item-merge-record';

/** Why a read gave no answer: the forge's error kind, or one of this module's own. */
export interface ForgeReadFailure {
  kind: string;
  message: string;
}
export type Failed = { failure: ForgeReadFailure };

type ForgeResult = Extract<CliForgeResponse, { ok: true }>['result'];
type ResultOf<Op extends ForgeResult['op']> = Extract<ForgeResult, { op: Op }>['value'];
export type PullRequestView = NonNullable<ResultOf<'pr.view'>>;
export type ForgeResolved = Extract<ResultOf<'resolve'>, { kind: 'resolved' }>;

type WithoutId<T> = T extends unknown ? Omit<T, 'operationId'> : never;
/** A request for one of `Op`, without the id that whoever sends it gives it. */
export type ForgeAsk<Op extends ForgeRequest['op']> = WithoutId<Extract<ForgeRequest, { op: Op }>>;
/** Ask the forge one of the two reads; the caller owns the transport and the credential. */
export type AskForge = (
  request: ForgeAsk<'resolve' | 'pr.view'>
) => Promise<{ result: ForgeResult } | Failed>;

/** The kind of a URL that names no pull request: no forge reads it, or it names an issue. */
export const NOT_A_PULL_REQUEST = 'not_a_pull_request';

const failed = (kind: string, message: string): Failed => ({ failure: { kind, message } });
const answeredAnother = (op: string): Failed =>
  failed('invalid_response', `the forge did not answer ${op}`);

/** The pull request the web URL `url` names. */
export async function pullRequestAt(ask: AskForge, url: string): Promise<PrRef | Failed> {
  const answer = await ask({ op: 'resolve', remote: url, web: true });
  if ('failure' in answer) return answer;
  if (answer.result.op !== 'resolve') return answeredAnother('resolve');
  const { value } = answer.result;
  if (value.kind !== 'resolved')
    return failed(NOT_A_PULL_REQUEST, 'no forge plugin reads this URL as a pull request');
  if (value.subject?.kind !== 'pr')
    return failed(NOT_A_PULL_REQUEST, 'the URL names an issue, not a pull request');
  return { repo: value.repo, number: value.subject.number };
}

/** What the forge shows of the pull request `ref`. */
export async function viewPullRequest(
  ask: AskForge,
  ref: PrRef
): Promise<{ view: PullRequestView } | Failed> {
  const answer = await ask({ op: 'pr.view', selector: { kind: 'number', ref } });
  if ('failure' in answer) return answer;
  if (answer.result.op !== 'pr.view') return answeredAnother('pr.view');
  return answer.result.value === null
    ? failed('not_found', 'the forge finds no such pull request')
    : { view: answer.result.value };
}

/**
 * The pull request opened from branch `head` of `repo`, or a null view when the forge shows
 * none. Without `state` it is the open one; `any` takes the newest in any state. With
 * `anyHeadRepo` the branch may be in any repository, a fork included. A plugin must declare
 * both (`PR_VIEW_ANY_STATE`, `PR_VIEW_ANY_HEAD_REPO`).
 */
export async function viewPullRequestOfHead(
  ask: AskForge,
  repo: PrRef['repo'],
  head: string,
  { state, anyHeadRepo = false }: { state?: 'any'; anyHeadRepo?: boolean } = {}
): Promise<{ view: PullRequestView | null } | Failed> {
  const answer = await ask({
    op: 'pr.view',
    selector: {
      kind: 'head',
      repo,
      ...(anyHeadRepo ? {} : { headRepo: repo }),
      head,
      ...(state === undefined ? {} : { state }),
    },
  });
  if ('failure' in answer) return answer;
  if (answer.result.op !== 'pr.view') return answeredAnother('pr.view');
  return { view: answer.result.value };
}

const UPDATE_PLUGIN =
  'Update the forge plugin: find its id with `archon plugin list`, then run `archon plugin update <id>`.';

/** The merge of a pull request the forge shows as merged, or what the forge left out of it. */
export function mergeFactsOf({
  pr,
  timestamps,
  merge_commit,
}: PullRequestView): ForgeMergeFacts | Failed {
  // The host does not invent a time the forge did not give.
  if (!timestamps?.merged_at)
    return failed('no_merge_time', `the forge plugin reported no merge time. ${UPDATE_PLUGIN}`);
  // The first merge recorded is kept, so a merge without its commit could never be completed.
  if (!merge_commit)
    return failed('no_merge_commit', `the forge plugin reported no merge commit. ${UPDATE_PLUGIN}`);
  return { change: pr.url, commit: merge_commit, at: timestamps.merged_at, branch: pr.base };
}

/** What one read of a pull request found; `url` is the forge's own URL for it. */
export type PullRequestAnswer =
  | { state: 'open' | 'closed'; url: string }
  | { state: 'merged'; url: string; merge: ForgeMergeFacts | Failed }
  | Failed;

/** The pull request at `url`, as the forge shows it now. */
export async function readPullRequestState(ask: AskForge, url: string): Promise<PullRequestAnswer> {
  const ref = await pullRequestAt(ask, url);
  if ('failure' in ref) return ref;
  const found = await viewPullRequest(ask, ref);
  if ('failure' in found) return found;
  const { pr } = found.view;
  return pr.state === 'merged'
    ? { state: pr.state, url: pr.url, merge: mergeFactsOf(found.view) }
    : { state: pr.state, url: pr.url };
}

/**
 * Read a pull request with the credential of the registered project `codebaseId`, never a
 * person's. It never throws: what it could not do is the failure.
 */
export type ReadPullRequest = (url: string, codebaseId: string) => Promise<PullRequestAnswer>;

/** A merged or closed pull request, and the commit its head was at. */
export interface EndedPullRequest {
  state: 'merged' | 'closed';
  headSha: string;
}

/**
 * What a forge knows about a branch and its local commits. An open pull request ends the
 * question. `ended` holds candidates: whether one covers the local work is the caller's to
 * prove. `commits` says whether the forge was asked about the commits, `unknown` when it does not
 * have one of them; a plugin that cannot
 * be asked gives no candidates, and `reason` says so with the operator's next step. `no_forge` means that
 * no forge serves the remote's host, so there was nobody to ask.
 */
export type BranchPullRequests =
  | { state: 'open'; url: string }
  | {
      state: 'none_open';
      ended: readonly EndedPullRequest[];
      commits: { kind: 'answered'; unknown: boolean } | { kind: 'unsupported'; reason: string };
    }
  | { state: 'no_forge' }
  | Failed;

/** A branch, and the full ids of the commits its local work ends at. */
export interface BranchPullRequestQuery {
  /** The git remote URL whose forge is asked. */
  remote: string;
  branch: string;
  commits: readonly string[];
  /** The registered project whose credential the read takes, never a person's. */
  codebaseId: string;
}

/** Read `BranchPullRequests`. It never throws: what it could not do is the failure. */
export type ReadBranchPullRequests = (query: BranchPullRequestQuery) => Promise<BranchPullRequests>;
