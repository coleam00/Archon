/** Identity as a reverse proxy supplies it: only on an install that configured the header. */
import { afterAll, beforeAll, beforeEach } from 'bun:test';

export const PROXY_HEADER = 'X-Archon-User';

function setProxyHeader(name: string | undefined): void {
  if (name === undefined) delete process.env.ARCHON_WEB_AUTH_HEADER;
  else process.env.ARCHON_WEB_AUTH_HEADER = name;
}

/** Every test in the file starts with {@link PROXY_HEADER} configured; one may unset or rename it. */
export function useProxyHeader(): void {
  let saved: string | undefined;
  beforeAll(() => {
    saved = process.env.ARCHON_WEB_AUTH_HEADER;
  });
  beforeEach(() => {
    setProxyHeader(PROXY_HEADER);
  });
  afterAll(() => {
    setProxyHeader(saved);
  });
}

/**
 * Sends one request as `user` with the header configured only while it runs, so the same
 * suite can also make requests as the operator of a solo install. Not for overlapping calls.
 */
export async function asProxyUser<T>(
  user: string,
  send: (headers: Record<string, string>) => Promise<T>
): Promise<T> {
  const saved = process.env.ARCHON_WEB_AUTH_HEADER;
  setProxyHeader(PROXY_HEADER);
  try {
    return await send({ [PROXY_HEADER]: user });
  } finally {
    setProxyHeader(saved);
  }
}
