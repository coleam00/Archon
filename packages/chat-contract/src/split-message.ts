export interface SplitMessageOptions {
  /** The most UTF-16 code units one part may hold, label included. */
  limit: number;
  /** Text appended to each part when a message needs more than one, such as `part 1/3`. */
  label?: (part: number, total: number) => string;
}

/**
 * Split a message into parts that each fit the platform's limit. A message within the limit
 * is returned whole and unlabelled. Otherwise each part ends at the last paragraph break that
 * fits, else the last line break, else a hard cut that never splits a surrogate pair. The
 * newlines at a cut are dropped; nothing else is.
 */
export function splitMessage(text: string, { limit, label }: SplitMessageOptions): string[] {
  if (!text) return [];
  if (text.length <= limit) return [text];
  if (!label) return cut(text, limit);
  // The label's length depends on the part count, which depends on the room the label
  // leaves, so grow the reserve until it covers every label of the resulting split.
  let reserve = 0;
  for (;;) {
    const parts = cut(text, limit - reserve);
    if (parts.length === 1) return parts;
    const labels = parts.map((_, index) => label(index + 1, parts.length));
    const needed = Math.max(...labels.map(l => l.length));
    if (needed <= reserve) return parts.map((part, index) => part + labels[index]);
    reserve = needed;
  }
}

function cut(text: string, size: number): string[] {
  // Below two code units an astral character could not fit in any part.
  if (size < 2) throw new Error(`Cannot split a message into parts of ${String(size)} characters`);
  const parts: string[] = [];
  let rest = text.replace(/^\n+/, '');
  while (rest.length > size) {
    let end = rest.lastIndexOf('\n\n', size);
    if (end <= 0) end = rest.lastIndexOf('\n', size);
    if (end <= 0) {
      end = size;
      const code = rest.charCodeAt(end - 1);
      if (code >= 0xd800 && code <= 0xdbff) end--;
    }
    const part = rest.slice(0, end).replace(/\n+$/, '');
    if (part) parts.push(part);
    rest = rest.slice(end).replace(/^\n+/, '');
  }
  if (rest) parts.push(rest);
  return parts;
}
