/**
 * Whether a URL in a GitHub API answer (`repository_url`, `issue_url`) names the requested
 * repository, or an issue or pull request in it when `number` is given.
 *
 * The host is not part of that test. GitHub and GitHub Enterprise Server build these URLs from
 * their own configured public URL, which says nothing about the address a client reached them on:
 * an enterprise instance behind a proxy, or reached by a second name, would fail an exact
 * comparison of an answer that is correct. The path is what carries the identity, and GitHub
 * echoes `owner/name` in its registered case (see `sameRepo` in ./pull-requests.ts), so compare
 * lowered.
 *
 * The suffix, not the whole path: an enterprise instance serves the API under a base path such as
 * `/api/v3`, which is where the client reached it, not what the repository is.
 *
 * `repoPath` is `location(repo).path`, percent-encoded as `URL.pathname` is, so neither side is
 * decoded.
 */
export function namesRepository(apiUrl: string, repoPath: string, number?: number): boolean {
  let pathname: string;
  try {
    pathname = new URL(apiUrl).pathname.toLowerCase();
  } catch {
    return false;
  }
  const repository = `/repos/${repoPath.toLowerCase()}`;
  return pathname.endsWith(
    number === undefined ? repository : `${repository}/issues/${String(number)}`
  );
}
