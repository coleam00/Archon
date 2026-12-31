import { githubRefusal, githubSend } from '@archon/core/github-auth/github-client';
import { z } from 'zod';

interface Repository {
  owner: string;
  repo: string;
}

export interface IssueRef extends Repository {
  issue_number: number;
}

const commentsSchema = z.array(
  z.object({
    body: z.string().nullish(),
    user: z.object({ login: z.string() }).nullish(),
  })
);
export type IssueComment = z.infer<typeof commentsSchema>[number];

/** The GitHub calls a conversation on an issue or pull request makes, with one token. */
export interface GitHubApi {
  createComment(target: IssueRef & { body: string }): Promise<void>;
  listComments(target: IssueRef): Promise<IssueComment[]>;
  defaultBranch(target: Repository): Promise<string>;
}

/**
 * `GitHubApi` over HTTP, on `token` and the REST root `apiBaseUrl`. A refusal throws a
 * `GitHubError` in GitHub's words, because the thread may show it.
 */
export function githubApi(apiBaseUrl: string, token: string): GitHubApi {
  const send = async (
    { owner, repo }: Repository,
    path: string,
    init?: RequestInit
  ): Promise<Response> => {
    const repository = `${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`;
    const url = `${apiBaseUrl}/repos/${repository}${path}`;
    const response = await githubSend(fetch, token, url, init);
    if (!response.ok) throw await githubRefusal(response);
    return response;
  };
  const comments = (issue: number): string => `/issues/${String(issue)}/comments`;
  return {
    async createComment({ issue_number: issue, body, ...repository }) {
      // The answer's body is not read: the comment is stored, whatever it says.
      await send(repository, comments(issue), { method: 'POST', body: JSON.stringify({ body }) });
    },
    async listComments({ issue_number: issue, ...repository }) {
      // Last 20 comments for context
      const query = '?per_page=20&sort=created&direction=desc';
      const response = await send(repository, `${comments(issue)}${query}`);
      return commentsSchema.parse(await response.json());
    },
    async defaultBranch(repository) {
      const response = await send(repository, '');
      return z.object({ default_branch: z.string() }).parse(await response.json()).default_branch;
    },
  };
}
