export const escapeRegExp = RegExp.escape;

/**
 * The end of an escaped newline or a terminal colour code, as pattern text. Both end in a letter
 * that is no part of the word after them, so a "not after a letter" check must let them pass.
 */
export const AFTER_ESCAPE = String.raw`(?<=\\[nrt]|\[[\d;]*m)`;
