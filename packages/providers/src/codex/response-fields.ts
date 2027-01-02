/**
 * The fields Archon reads from app-server responses. The user's own Codex version decides a
 * response's shape, so each is read narrowly and the response is not trusted whole.
 */

/** The id of the thread or turn a response names. */
export function idAt(value: unknown, key: 'thread' | 'turn'): string | undefined {
  const nested =
    typeof value === 'object' && value !== null
      ? (value as Record<string, unknown>)[key]
      : undefined;
  const id =
    typeof nested === 'object' && nested !== null ? (nested as { id?: unknown }).id : undefined;
  return typeof id === 'string' && id.length > 0 ? id : undefined;
}

/** The Codex home the app-server reports in its `initialize` response, for error messages. */
export function codexHomeOf(initializeResponse: unknown): string {
  const home =
    typeof initializeResponse === 'object' && initializeResponse !== null
      ? (initializeResponse as { codexHome?: unknown }).codexHome
      : undefined;
  return typeof home === 'string' && home.length > 0 ? home : 'the Codex home';
}

/** The model Codex names in its answer to starting, resuming or forking a thread. */
export function modelOf(threadResponse: unknown): string | undefined {
  const model =
    typeof threadResponse === 'object' && threadResponse !== null
      ? (threadResponse as { model?: unknown }).model
      : undefined;
  return typeof model === 'string' && model.length > 0 ? model : undefined;
}
