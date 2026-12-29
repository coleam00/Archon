import { isLoopbackHost } from '@archon/paths/loopback';
import { publicUrl } from '@archon/paths/public-url';
import { problemOf, type CheckResult } from './doctor-check';

const label = 'Public URL';
const DOCS = 'https://archon.diy/deployment/public-url/';
const SET_URL = `Set ARCHON_PUBLIC_URL: ${DOCS}`;

/** The one fetch call the check makes; injected by tests. */
export type ProbeFetch = (url: string, init: RequestInit) => Promise<Response>;

/**
 * Whether a hosted AI client could reach `/mcp`: `ARCHON_PUBLIC_URL` is set, valid, and
 * `<base>/mcp` answers a request without a token with Archon's own `Bearer` challenge. A
 * redirect is not followed: a login page or access proxy in front is the failure to report.
 */
export async function checkPublicUrl(
  env: NodeJS.ProcessEnv,
  fetchFn: ProbeFetch = fetch
): Promise<CheckResult> {
  let url: ReturnType<typeof publicUrl>;
  try {
    url = publicUrl(env);
  } catch (error) {
    return { label, status: 'fail', ...problemOf(error), fixes: [SET_URL] };
  }
  if (url === undefined)
    return {
      label,
      status: 'skip',
      message: `ARCHON_PUBLIC_URL not set; hosted AI clients (claude.ai, ChatGPT) and chat console links need it (${DOCS})`,
      fixes: [SET_URL],
    };
  if (isLoopbackHost(new URL(url.origin).hostname))
    return {
      label,
      status: 'warn',
      message: `${url.base} is loopback: only clients on this machine can reach it`,
      fixes: [],
    };
  const mcp = `${url.base}/mcp`;
  let res: Response;
  try {
    res = await fetchFn(mcp, { redirect: 'manual', signal: AbortSignal.timeout(5000) });
  } catch (error) {
    return {
      label,
      status: 'warn',
      ...problemOf(
        error,
        message =>
          `${mcp} did not answer: ${message}; is \`archon serve\` running and the proxy or tunnel up?`
      ),
      fixes: ['Check that `archon serve` is running and that the proxy or tunnel is up'],
    };
  }
  // The auth-scheme token of the challenge, never the body's prose.
  const scheme = res.headers.get('www-authenticate')?.trim().split(/[\s,]/, 1)[0];
  if (res.status === 401 && scheme?.toLowerCase() === 'bearer')
    return { label, status: 'pass', message: `${mcp} answers with Archon's Bearer challenge` };
  const fix = 'check the host, and that no login proxy sits in front of /mcp';
  return {
    label,
    status: 'fail',
    message: `${mcp} answered ${res.status}${scheme ? ` (${scheme} challenge)` : ' without a Bearer challenge'}, not Archon's 401 Bearer challenge: ${fix}`,
    fixes: [fix],
  };
}
