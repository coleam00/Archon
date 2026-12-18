/** Text collapsed onto one line, its whitespace runs single spaces, for a line of attention text. */
export const oneLine = (text: string): string => text.split(/\s+/u).join(' ').trim();
