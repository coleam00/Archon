/**
 * What each line of the attention stream (`attention-watch.ts`) asks of whoever reads it,
 * and the levels a watcher picks lines by. One classifier decides, for every surface.
 */
import { z } from 'zod';
import { attentionStreamLineSchema, type AttentionStreamLine } from './attention-watch';

/** What a stream line asks of whoever reads it. */
export const attentionNeedsSchema = z.enum(['answer', 'look', 'nothing']);
export type AttentionNeeds = z.infer<typeof attentionNeedsSchema>;

/** A stream line as a watcher receives it: the line and what it asks of its reader. */
export const classifiedAttentionStreamLineSchema = attentionStreamLineSchema.and(
  z.object({ needs: attentionNeedsSchema })
);
export type ClassifiedAttentionStreamLine = AttentionStreamLine & { needs: AttentionNeeds };

/**
 * How much of the stream a watcher receives: `quiet` is the lines someone has to act on
 * and the close of an item it was shown; `notices` adds what happened to work that nobody
 * has to act on; `protocol` is every line, for a program that keeps an open set.
 */
export const attentionWatchLevelSchema = z.enum(['quiet', 'notices', 'protocol']);
export type AttentionWatchLevel = z.infer<typeof attentionWatchLevelSchema>;

/**
 * The one rule for a watcher at `level`: what each stream line asks of its reader, and
 * whether the watcher receives it. A fresh reader per stream returns each line it shows
 * with its `needs`, and undefined for a line it does not show.
 *
 * `needs` says only what someone must do:
 * - `answer`: an item that takes an answer.
 * - `look`: an item nothing can describe; a sub-run whose process is on another host and was not
 *   seen for a while; a usage-limit wait, which the operator may end
 *   sooner by changing the credential or the limit; a stalled stream, whose turn only the
 *   operator ends; a run that failed, completed with a
 *   failed outcome, or lost its owner; work that waits for a waker while none passes; and a
 *   stream that lost coverage, cannot read, or ended.
 * - `nothing`: everything else, a run its executor is stopping among them, and the close of an item (`resolved`, `unmatched`),
 *   which leaves nothing to do.
 *
 * The level decides what is shown. Every level shows the `answer` and `look` lines and
 * the close of an item that needed someone, so nobody keeps working on an ask that was
 * answered or moved. Every level also shows `reading`, which takes back the `not_reading` line
 * it was shown. `notices` adds the other `nothing` lines about work, among them a
 * `notice`, which says what a run did; `ready` and `bookmark` only sync a `protocol` reader.
 *
 * `resumed` is for a stream that continues an earlier one from a cursor. The reader did
 * not see which items that earlier stream showed, so it shows every close: telling a
 * reader that an item it never held has closed is harmless, and dropping the close of
 * one it holds leaves it working on an ask that is gone.
 */
export function attentionWatchReader(
  level: AttentionWatchLevel,
  options: { resumed?: boolean } = {}
): (line: AttentionStreamLine) => ClassifiedAttentionStreamLine | undefined {
  const shown = new Set<string>();
  /** What `line` asks, and whether every level shows it although it asks nothing. */
  const read = (line: AttentionStreamLine): { needs: AttentionNeeds; alwaysShown?: boolean } => {
    switch (line.type) {
      case 'attention':
        switch (line.item.kind) {
          case 'ask':
            shown.add(line.item.ref);
            return { needs: 'answer' };
          case 'unreadable':
          case 'owner_lost':
          case 'overdue_wait':
          case 'stopped':
          case 'run_failed':
          case 'refused_start':
          case 'preparation_lost':
          case 'unreadable_start':
          case 'undrained_start':
          case 'unmet_hold':
          case 'drain_failed':
          case 'usage_limited_start':
          case 'no_waker':
          case 'unread_trigger_files':
          case 'overdue_clock':
          case 'wake_job_failing':
          case 'event_sources':
          case 'container_leaked':
          case 'processes_left':
          case 'usage_limit':
          case 'stalled':
          case 'owner_elsewhere':
            shown.add(line.item.ref);
            return { needs: 'look' };
          case 'stopping':
            return { needs: 'nothing' };
        }
        return line.item satisfies never;
      case 'resolved':
      case 'unmatched':
        return {
          needs: 'nothing',
          alwaysShown: shown.delete(line.ref) || options.resumed === true,
        };
      case 'terminal':
        // A run that ran to the end and judged its work unsuccessful needs a look too. A prompt
        // to read the run, not a verdict on it: a named outcome spelled `failed` gets one too,
        // though it does not make the run a failed one (`runSaysFailed`).
        return {
          needs: line.status === 'failed' || line.outcome === 'failed' ? 'look' : 'nothing',
        };
      case 'owner_lost':
      case 'degraded':
      case 'error':
        return { needs: 'look' };
      case 'reading':
        // Sent only after a `not_reading` line, which every level was shown.
        return { needs: 'nothing', alwaysShown: true };
      case 'resumed':
      case 'notice':
      case 'ready':
      case 'bookmark':
        return { needs: 'nothing' };
    }
    return line satisfies never;
  };
  return line => {
    const { needs, alwaysShown } = read(line);
    const passes =
      level === 'protocol' ||
      needs !== 'nothing' ||
      alwaysShown === true ||
      (level === 'notices' && line.type !== 'ready' && line.type !== 'bookmark');
    return passes ? { ...line, needs } : undefined;
  };
}
