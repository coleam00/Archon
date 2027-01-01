/** Which project a start with no run is in: the one rule every read that places a start takes. */

/** What a start records of its project: the project itself, and the folder it launches in. */
export interface StartPlace {
  /** Null when its folder gave none, and on a start an older binary recorded. */
  codebaseId: string | null;
  /** Null when its stored intent does not read. */
  cwd: string | null;
}

/**
 * Reads the project a start is in: the recorded one while it is registered, so a folder that was
 * moved or unmounted changes nothing, else the one registered at its folder. Null when neither is.
 */
export function startProject<T>(
  registered: (codebaseId: string) => Promise<T | null>,
  atFolder: (cwd: string) => Promise<T | null>
): (place: StartPlace) => Promise<T | null> {
  return async ({ codebaseId, cwd }) =>
    (codebaseId === null ? null : await registered(codebaseId)) ??
    (cwd === null ? null : await atFolder(cwd));
}
