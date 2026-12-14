/**
 * A map label's pill and how much of a label it shows. Its own module because the forward
 * hand-offs (`map-layout.ts`) and the send-backs (`map-send-backs.ts`) both word their pills by
 * it, and the layout imports the send-backs.
 */
import { PILL_H, PILL_LINE, pillWidth } from './map-sizes';

/** The most lines a forward hand-off's pill holds (issue #146). */
export const PILL_MAX_LINES = 2;

/** A pill's size for its text lines, stacked `PILL_LINE` apart. */
export function pillSize(lines: readonly string[]): { w: number; h: number } {
  return {
    w: Math.max(...lines.map(line => pillWidth(line))),
    h: PILL_H + PILL_LINE * (lines.length - 1),
  };
}

/**
 * A label's pill: one line per outcome, the last without its comma, while they fit in
 * `PILL_MAX_LINES`; past that, one line naming the first outcome and how many more.
 */
export function pillOf(
  parts: readonly string[]
): { lines: string[]; w: number; h: number } | undefined {
  if (parts.length === 0) return undefined;
  const lines =
    parts.length > PILL_MAX_LINES
      ? [moreOf(parts)]
      : parts.map((part, i) => (i < parts.length - 1 ? `${part},` : part));
  return { lines, ...pillSize(lines) };
}

const moreOf = (parts: readonly string[]): string =>
  `${parts[0] ?? ''} +${(parts.length - 1).toString()}`;
