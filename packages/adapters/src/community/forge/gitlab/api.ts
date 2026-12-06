import { forgeFetch } from '../../../utils/forge-request';
import type { GitLabClient } from './types';

/** One GitLab REST v4 call; a failure throws a `ForgeHttpError` carrying the status. */
export async function gitlabApi<T>(
  client: GitLabClient,
  method: string,
  path: string,
  body?: unknown
): Promise<T> {
  const response = await forgeFetch(
    `${client.gitlabUrl}/api/v4${path}`,
    {
      method,
      headers: {
        'PRIVATE-TOKEN': client.token,
        'Content-Type': 'application/json',
      },
      body: body ? JSON.stringify(body) : undefined,
    },
    `GitLab API ${method} ${path}`
  );
  return response.json() as Promise<T>;
}
