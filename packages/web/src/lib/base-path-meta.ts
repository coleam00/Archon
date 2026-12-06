/**
 * The meta tag through which the server announces the base path. Owned here;
 * the server's `renderIndexHtml` is checked against it (static-cache.test.ts).
 * No DOM types: the server's type-check compiles this file.
 */
export const BASE_PATH_META_NAME = 'archon-base-path';
