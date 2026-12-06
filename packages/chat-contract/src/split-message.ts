const NEWLINE = 10;

/**
 * Split a message into parts of at most `limit` UTF-16 code units. A message within the limit
 * is returned whole. Otherwise each part ends at the last paragraph break that fits, else the
 * last line break, else a hard cut that never splits a surrogate pair. The newlines at a cut are
 * dropped, and so is a blank paragraph at the start; nothing else is. `limit` must be at least 2,
 * the size of one astral character.
 */
export function splitMessage(text: string, limit: number): string[] {
  if (!(limit >= 2)) throw new Error(`Cannot split a message into parts of ${String(limit)}`);
  if (text.length <= limit) return text ? [text] : [];
  const parts: string[] = [];
  // The start of a message is a paragraph boundary, so a blank paragraph there goes.
  let rest = text.replace(/^\n{2,}/, '');
  while (rest.length > limit) {
    const end = cutPoint(rest, limit);
    // A run of three or more newlines can leave some before the cut point.
    const part = rest.slice(0, newlinesBefore(rest, end));
    if (part) parts.push(part);
    rest = rest.slice(newlinesAfter(rest, end));
  }
  if (rest) parts.push(rest);
  return parts;
}

/** Where to cut `text` so the part before it fits `limit`. */
function cutPoint(text: string, limit: number): number {
  const paragraph = text.lastIndexOf('\n\n', limit);
  if (paragraph > 0) return paragraph;
  // A leading newline counts: when it is the only break that fits, the cut falls on it.
  const line = text.lastIndexOf('\n', limit);
  if (line >= 0) return line;
  const code = text.charCodeAt(limit - 1);
  return code >= 0xd800 && code <= 0xdbff ? limit - 1 : limit;
}

function newlinesBefore(text: string, index: number): number {
  let i = index;
  while (i > 0 && text.charCodeAt(i - 1) === NEWLINE) i--;
  return i;
}

function newlinesAfter(text: string, index: number): number {
  let i = index;
  while (text.charCodeAt(i) === NEWLINE) i++;
  return i;
}
