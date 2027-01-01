import { setTimeout as delay } from 'node:timers/promises';
import {
  CHECKS_COMMIT_SINCE,
  PR_VIEW_ANY_HEAD_REPO,
  PR_VIEW_ANY_STATE,
  RESOLVE_SUBJECT,
  type ForgeError,
  type ForgeMutationRequest,
  type ForgeRequest,
  type ForgeResponse,
  type PluginMetadata,
  isMutationRequest,
  mutationTarget,
  mutationAttempt,
} from '@archon/forge/operations';
import type { Fetch } from '@archon/core/github-auth/github-client';
import {
  githubErrorDetail,
  githubRemoteAliases,
  handleGithubRepoIdentity,
  parseRemote,
  parseSubjectUrl,
  type Sleep,
} from './api';
import { handleGithubActorSelf } from './actor';
import { handleGithubChecksLogs } from './check-logs';
import { handleGithubChecksCommit, handleGithubChecksState } from './commit-checks';
import { revalidatingFetch } from './conditional-fetch';
import { handleGithubWorkItemComments } from './comments';
import { handleGithubPrFiles, handleGithubRepoFile } from './files';
import { handleGithubPrMergeState } from './merge-state';
import { handleGithubMutation } from './lifecycle';
import { handleGithubPrHead, handleGithubPrOfCommit, handleGithubPrView } from './pull-requests';
import { handleGithubPrReviews } from './reviews';
import { handleGithubRepoOverview } from './repo-overview';
import {
  handleGithubRepoLabelsList,
  handleGithubWorkItemLabelAdded,
  handleGithubWorkItemList,
  handleGithubWorkItemOpened,
  handleGithubWorkItemView,
} from './workitems';
import { handleGithubPrThreads } from './review-threads';
import { handleGithubWorkItemSearch } from './search';

const GITHUB_MARK_SVG =
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16"><path d="M8 0c4.42 0 8 3.58 8 8a8.013 8.013 0 0 1-5.45 7.59c-.4.08-.55-.17-.55-.38 0-.27.01-1.13.01-2.2 0-.75-.25-1.23-.54-1.48 1.78-.2 3.65-.88 3.65-3.95 0-.88-.31-1.59-.82-2.15.08-.2.36-1.02-.08-2.12 0 0-.67-.22-2.2.82-.64-.18-1.32-.27-2-.27-.68 0-1.36.09-2 .27-1.53-1.03-2.2-.82-2.2-.82-.44 1.1-.16 1.92-.08 2.12-.51.56-.82 1.28-.82 2.15 0 3.06 1.86 3.75 3.64 3.95-.23.2-.44.55-.51 1.07-.46.21-1.61.55-2.33-.66-.15-.24-.6-.83-1.23-.82-.67.01-.27.38.01.53.34.19.73.9.82 1.13.16.45.68 1.31 2.69.94 0 .67.01 1.3.01 1.49 0 .21-.15.45-.55.38A7.995 7.995 0 0 1 0 8c0-4.42 3.58-8 8-8Z"/></svg>';

export const githubPluginMetadata = {
  protocol: 1,
  name: 'github',
  version: '1',
  forge: 'github',
  hosts: ['github.com'],
  remoteAliases: Object.fromEntries(githubRemoteAliases),
  capabilities: [
    'resolve',
    RESOLVE_SUBJECT,
    'checks.state',
    'checks.commit',
    CHECKS_COMMIT_SINCE,
    'checks.logs',
    'workitem.view',
    'workitem.comments',
    'workitem.create',
    'workitem.labels.set',
    'workitem.label.add',
    'workitem.label.remove',
    'workitem.assignee.add',
    'workitem.assignee.remove',
    'workitem.comment.upsert',
    'workitem.close',
    'workitem.edit-body',
    'workitem.list',
    'workitem.label.added',
    'workitem.opened',
    'workitem.search',
    'repo.labels.list',
    'repo.label.ensure',
    'pr.view',
    PR_VIEW_ANY_STATE,
    PR_VIEW_ANY_HEAD_REPO,
    'pr.of-commit',
    'pr.create',
    'pr.edit',
    'pr.ready',
    'pr.draft',
    'pr.close',
    'pr.push',
    'comment.upsert',
    'pr.merge',
    'checks.rerun',
    'pr.reviews',
    'pr.threads',
    'pr.merge-state',
    'pr.head',
    'pr.files',
    'repo.file',
    'pr.thread.reply',
    'pr.thread.resolve',
    'pr.review.submit',
    'attachment.put',
    'actor.self',
    'repo.overview',
    'repo.identity',
  ],
  display: { name: 'GitHub', icon: Buffer.from(GITHUB_MARK_SVG).toString('base64') },
  mutationConditions: { 'pr.merge': ['head'] },
  token_env: ['GH_TOKEN', 'GITHUB_TOKEN'],
  remedies: {
    // Per-user GitHub empties the shared token and hides the host's `gh` login from a run
    // whose user has not connected, so only connecting fixes that refusal. It comes first
    // because a run's short reason shows only the start of the line. The text is the same in
    // App and token mode, so it must not send an App install to a token variable: the server
    // does not start with both (`selectGitHubAuthMode`).
    no_credential:
      'With per-user GitHub on, run `archon auth github` or use the Web UI Settings page to ' +
      'connect your GitHub identity. Otherwise use `gh auth login`, or, only on an install ' +
      "with no GitHub App, set `GH_TOKEN` or `GITHUB_TOKEN` in Archon's env file " +
      '(`~/.archon/.env`, `ARCHON_HOME/.env` when configured, or `/.archon/.env` in Docker). ' +
      "Archon's server does not start with either variable set beside GitHub App credentials.",
  },
} satisfies PluginMetadata;

export interface GitHubOperationOptions {
  readonly token: string | undefined;
  readonly fetch?: Fetch;
  /** Where answers to reads are kept to be revalidated; absent, every read is full. */
  readonly cacheDir?: string;
  /** The wait between a write's repeated reads; tests replace it so they do not sleep. */
  readonly sleep?: Sleep;
  /** Ends a `pr.push`; tests replace the real deadline to end one at a known moment. */
  readonly pushDeadline?: AbortSignal;
}

function failure(operationId: string, error: ForgeError): ForgeResponse {
  return { operationId, ok: false, error };
}

type ReadOp = Exclude<ForgeRequest['op'], 'resolve' | ForgeMutationRequest['op']>;
type ReadHandler<Op extends ReadOp> = (
  request: Extract<ForgeRequest, { op: Op }>,
  fetchImpl: Fetch,
  token: string
) => Promise<ForgeResponse>;

const readHandlers: { [Op in ReadOp]: ReadHandler<Op> } = {
  'workitem.view': handleGithubWorkItemView,
  'workitem.list': handleGithubWorkItemList,
  'workitem.label.added': handleGithubWorkItemLabelAdded,
  'workitem.opened': handleGithubWorkItemOpened,
  'workitem.search': handleGithubWorkItemSearch,
  'workitem.comments': handleGithubWorkItemComments,
  'repo.labels.list': handleGithubRepoLabelsList,
  'pr.view': handleGithubPrView,
  'pr.of-commit': handleGithubPrOfCommit,
  'pr.reviews': handleGithubPrReviews,
  'pr.threads': handleGithubPrThreads,
  'pr.merge-state': handleGithubPrMergeState,
  'pr.head': handleGithubPrHead,
  'pr.files': handleGithubPrFiles,
  'repo.file': handleGithubRepoFile,
  'checks.state': handleGithubChecksState,
  'checks.commit': handleGithubChecksCommit,
  'checks.logs': handleGithubChecksLogs,
  'actor.self': handleGithubActorSelf,
  'repo.overview': handleGithubRepoOverview,
  'repo.identity': handleGithubRepoIdentity,
};

type ResolveValue = Extract<
  Extract<ForgeResponse, { ok: true }>['result'],
  { op: 'resolve' }
>['value'];

/** A Git remote's repository, or with `web` the issue or pull request a web URL names. */
function resolveGithub(remote: string | null, web: boolean): ResolveValue {
  const subject = web ? parseSubjectUrl(remote) : null;
  const repo = web ? subject?.repo : parseRemote(remote);
  if (!repo) return { kind: 'none', forge: 'none' };
  const resolved = {
    kind: 'resolved' as const,
    forge: 'github',
    repo,
    plugin: githubPluginMetadata,
  };
  return subject ? { ...resolved, subject: subject.subject } : resolved;
}

export async function handleGithubOperation(
  request: ForgeRequest,
  options: GitHubOperationOptions
): Promise<ForgeResponse> {
  try {
    if (request.op === 'resolve') {
      return {
        operationId: request.operationId,
        ok: true,
        result: { op: 'resolve', value: resolveGithub(request.remote, request.web === true) },
      };
    }

    if (!options.token) {
      const error = {
        kind: 'no_credential' as const,
        message: 'ARCHON_FORGE_TOKEN is required for GitHub operations',
      };
      // A mutation refused for want of a credential never reached GitHub.
      return isMutationRequest(request)
        ? {
            operationId: request.operationId,
            ok: false,
            error,
            mutation: {
              op: request.op,
              target: mutationTarget(request),
              outcome: 'refused',
              ...mutationAttempt(request),
            },
          }
        : failure(request.operationId, error);
    }
    const fetchImpl = options.fetch ?? globalThis.fetch;
    const token = options.token;
    const sleep = options.sleep ?? ((ms, signal) => delay(ms, undefined, { signal }));
    if (isMutationRequest(request))
      return await handleGithubMutation(request, fetchImpl, token, sleep, options.pushDeadline);
    // Keyed by the request's own op, the handler takes that request; TypeScript cannot
    // correlate the table's members with the request union on its own.
    const read = readHandlers[request.op] as ReadHandler<ReadOp>;
    // Wrapped only here, after writes have returned: the reads inside a write are always full.
    const readFetch = options.cacheDir ? revalidatingFetch(fetchImpl, options.cacheDir) : fetchImpl;
    // A read that fails temporarily is repeated by the host, which records the repeats.
    return await read(request, readFetch, token);
  } catch (cause) {
    return failure(request.operationId, githubErrorDetail(cause));
  }
}
