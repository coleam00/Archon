/** `text` as one shell word: bare when it needs no quoting, POSIX single-quoted otherwise. */
export const shellWord = (text: string): string =>
  /^[\w@%+=:,./-]+$/u.test(text) ? text : `'${text.replaceAll("'", `'\\''`)}'`;
