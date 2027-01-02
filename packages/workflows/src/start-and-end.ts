/**
 * `text` cut to its first `start` and last `end` characters, with how much is missing between
 * them; all of it when it is no longer than both. A failure's start names the step, and its end is
 * what the program said last. `more` is added to the gap, such as where to read the whole text.
 */
export function startAndEnd(
  text: string,
  { start, end, more = '' }: { start: number; end: number; more?: string }
): string {
  if (text.length <= start + end) return text;
  const missing = String(text.length - start - end);
  return `${text.slice(0, start)} …[${missing} characters left out${more}]… ${text.slice(-end)}`;
}
