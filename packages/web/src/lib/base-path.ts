import { BASE_PATH_META_NAME } from './base-path-meta';

/**
 * Path prefix the UI is served under, e.g. `/tools/archon` behind a reverse
 * proxy that strips it before forwarding (`ARCHON_BASE_PATH` on the server).
 * The server announces it in `index.html`; empty when served at the root.
 */
export function readBasePath(
  doc: Pick<Document, 'querySelector'> | undefined = globalThis.document
): string {
  return doc?.querySelector(`meta[name="${BASE_PATH_META_NAME}"]`)?.getAttribute('content') ?? '';
}

export const BASE_PATH = readBasePath();

/** An absolute path on the server (`/api/...`) as the browser must request it. */
export function withBasePath(path: string): string {
  return `${BASE_PATH}${path}`;
}
