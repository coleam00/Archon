/**
 * Text collapsed onto one line, for a line of terminal text. Most of it is written by others: a
 * question, a title, a publisher's description. A line break in it could print what reads as
 * another entry, and an escape code could rewrite the terminal, so every run of whitespace,
 * control and format characters becomes one space.
 */
export const oneLine = (text: string): string => text.replace(/[\p{Cc}\p{Cf}\s]+/gu, ' ').trim();
