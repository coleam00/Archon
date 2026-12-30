/**
 * Git smart HTTP as GitHub serves it, answered by `git http-backend` over the bare
 * repositories under `projectRoot`. The caller decides who may ask, before it calls this.
 */
export async function answerGitHttp(
  request: Request,
  { projectRoot, home, user }: { projectRoot: string; home: string; user: string }
): Promise<Response> {
  const { pathname, search } = new URL(request.url);
  const body = new Uint8Array(await request.arrayBuffer());
  const backend = Bun.spawn(['git', 'http-backend'], {
    env: {
      PATH: process.env.PATH,
      HOME: home,
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_PROJECT_ROOT: projectRoot,
      GIT_HTTP_EXPORT_ALL: '1',
      // The protocol version the client asked for: version 2 serves a fetch by commit.
      GIT_PROTOCOL: request.headers.get('git-protocol') ?? '',
      // http-backend enables receive-pack only for an authenticated user.
      REMOTE_USER: user,
      PATH_INFO: pathname,
      QUERY_STRING: search.slice(1),
      REQUEST_METHOD: request.method,
      CONTENT_TYPE: request.headers.get('content-type') ?? '',
      CONTENT_LENGTH: String(body.length),
      HTTP_CONTENT_ENCODING: request.headers.get('content-encoding') ?? '',
    },
    stdin: body,
    stdout: 'pipe',
    stderr: 'ignore',
  });
  const output = Buffer.from(await new Response(backend.stdout).arrayBuffer());
  await backend.exited;
  const split = output.indexOf('\r\n\r\n');
  const headers = new Headers();
  let status = 200;
  for (const line of output.subarray(0, split).toString('latin1').split('\r\n')) {
    const colon = line.indexOf(':');
    const [name, value] = [line.slice(0, colon).trim(), line.slice(colon + 1).trim()];
    if (name.toLowerCase() === 'status') status = Number.parseInt(value, 10);
    else headers.append(name, value);
  }
  return new Response(output.subarray(split + 4), { status, headers });
}

/** The user and password of a request's Basic login; empty without one. */
export function basicLogin(request: Request): { user?: string; password?: string } {
  const basic = /^basic (.+)$/i.exec(request.headers.get('authorization') ?? '')?.[1];
  const [user, password] = basic ? atob(basic).split(':') : [];
  return { user, password };
}

/** How GitHub refuses git without a login that can read the repository. */
export function loginRequired(): Response {
  return new Response('Unauthorized', {
    status: 401,
    headers: { 'WWW-Authenticate': 'Basic realm="fixture"' },
  });
}
