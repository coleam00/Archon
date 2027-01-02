import { githubRefusal, githubSend } from '@archon/core/github-auth/github-client';
import type { GitHubHost } from '@archon/git';
import { z } from 'zod';
import { githubGraphqlRefusal, graphqlDocument } from './api';

interface Repository {
  owner: string;
  repo: string;
}

export interface IssueRef extends Repository {
  issue_number: number;
}

export interface IssueComment {
  /** The login as GitHub shows it, a bot's with `[bot]`; null when GitHub names no author. */
  author: string | null;
  body: string;
}

// REST cannot answer this in one request: its comments of one issue come oldest first, and it
// takes no sort. A connection's `last` holds the newest, in written order.
const NEWEST_COMMENTS = 'comments(last:20){nodes{body author{__typename login}}}';
const COMMENTS_QUERY = `query($owner:String!,$repo:String!,$number:Int!){repository(owner:$owner,name:$repo){issueOrPullRequest(number:$number){... on Issue{${NEWEST_COMMENTS}} ... on PullRequest{${NEWEST_COMMENTS}}}}}`;
const commentsSchema = z.object({
  repository: z.object({
    issueOrPullRequest: z.object({
      comments: z.object({
        nodes: z.array(
          z.object({
            body: z.string(),
            author: z.object({ __typename: z.string(), login: z.string() }).nullable(),
          })
        ),
      }),
    }),
  }),
});

/** The GitHub calls a conversation on an issue or pull request makes, with one token. */
export interface GitHubApi {
  createComment(target: IssueRef & { body: string }): Promise<void>;
  /** The newest 20 comments of the thread, oldest first. */
  listComments(target: IssueRef): Promise<IssueComment[]>;
  defaultBranch(target: Repository): Promise<string>;
}

/**
 * `GitHubApi` over HTTP, on `token` and the API addresses of `github`. A refusal throws a
 * `GitHubError` in GitHub's words, because the thread may show it.
 */
export function githubApi(
  github: Pick<GitHubHost, 'apiBaseUrl' | 'graphqlUrl'>,
  token: string
): GitHubApi {
  const send = async (
    { owner, repo }: Repository,
    path: string,
    init?: RequestInit
  ): Promise<Response> => {
    const repository = `${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`;
    const url = `${github.apiBaseUrl}/repos/${repository}${path}`;
    const response = await githubSend(fetch, token, url, init);
    if (!response.ok) throw await githubRefusal(response);
    return response;
  };
  return {
    async createComment({ issue_number: issue, body, ...repository }) {
      // The answer's body is not read: the comment is stored, whatever it says.
      await send(repository, `/issues/${String(issue)}/comments`, {
        method: 'POST',
        body: JSON.stringify({ body }),
      });
    },
    async listComments({ issue_number: number, owner, repo }) {
      const { data, errors } = await graphqlDocument(
        fetch,
        token,
        github.graphqlUrl,
        COMMENTS_QUERY,
        { owner, repo, number }
      );
      if (errors.length > 0) throw githubGraphqlRefusal(errors);
      const { nodes } = commentsSchema.parse(data).repository.issueOrPullRequest.comments;
      return nodes.map(({ body, author }) => ({
        body,
        // GraphQL leaves out the `[bot]` that GitHub's pages, REST and webhooks show.
        author: author && (author.__typename === 'Bot' ? `${author.login}[bot]` : author.login),
      }));
    },
    async defaultBranch(repository) {
      const response = await send(repository, '');
      return z.object({ default_branch: z.string() }).parse(await response.json()).default_branch;
    },
  };
}
