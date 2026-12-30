/** The local pages login returns to: the console, and the OAuth consent page an MCP client's sign-in uses. */
function isReturnPath(pathname: string): boolean {
  return (
    pathname === '/console' || pathname.startsWith('/console/') || pathname === '/oauth/consent'
  );
}

export function loginReturnDestination(state: unknown): string {
  if (typeof state !== 'object' || state === null || !('returnTo' in state)) return '/console';
  const { returnTo } = state;
  if (typeof returnTo !== 'string' || !returnTo.startsWith('/')) return '/console';

  // Login returns only to a local page, never to an external URL or itself.
  const origin = 'https://archon.invalid';
  try {
    const destination = new URL(returnTo, origin);
    if (destination.origin === origin && isReturnPath(destination.pathname)) {
      return destination.pathname + destination.search + destination.hash;
    }
  } catch {
    // Invalid navigation state has no destination to restore.
  }
  return '/console';
}

/** Whether this page carries a signed OAuth query: an MCP client's authorization is under way. */
export function hasSignedOAuthQuery(search: string): boolean {
  return new URLSearchParams(search).has('sig');
}

/**
 * The URL the server continues an OAuth authorization at, when a response carries one: the
 * consent page after sign-in, or the client's redirect after consent. Undefined otherwise.
 */
export function oauthContinuation(data: unknown): string | undefined {
  if (typeof data !== 'object' || data === null || !('redirect' in data) || !('url' in data))
    return undefined;
  return data.redirect === true && typeof data.url === 'string' ? data.url : undefined;
}
