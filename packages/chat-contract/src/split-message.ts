/**
 * Split a message into parts of at most `limit` UTF-16 code units. A message within the limit
 * is returned whole. Otherwise each part ends at the last paragraph break that fits, else the
 * last line break, else a hard cut that never splits a surrogate pair. The newlines at a cut
 * are dropped; nothing else is. `limit` must be at least 2, the size of one astral character.
 */
export function splitMessage(text: string, limit: number): string[] {
  if (!(limit >= 2)) throw new Error(`Cannot split a message into parts of ${String(limit)}`);
  const parts: string[] = [];
  let rest = text;
  while (rest.length > limit) {
    let end = rest.lastIndexOf('\n\n', limit);
    if (end <= 0) end = rest.lastIndexOf('\n', limit);
    if (end <= 0) {
      end = limit;
      const code = rest.charCodeAt(end - 1);
      if (code >= 0xd800 && code <= 0xdbff) end--;
    }
    // A run of three or more newlines can leave one before the cut point.
    const part = rest.slice(0, end).replace(/\n+$/, '');
    if (part) parts.push(part);
    rest = rest.slice(end).replace(/^\n+/, '');
  }
  if (rest) parts.push(rest);
  return parts;
}
