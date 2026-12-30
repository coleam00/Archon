/** What the attention items about files that do not read say: the trigger and the event files. */
import type { AttentionQueueItem } from './attention-queue-item';
import { oneLine } from './one-line';
import type { TriggerFileReport } from './schemas/run-metadata';

/** Each trigger file that does not read: the file, why, and the command that fixes it. */
export function unreadTriggerFileLines(files: readonly TriggerFileReport[]): string[] {
  return files.flatMap(({ file, reason, fix }) => [
    `  ${file}: ${oneLine(reason)}`,
    `    fix: ${fix}`,
  ]);
}

/** The install's trigger files that do not read, and what refuses only their own starts. */
export function unreadTriggerFilesLines(
  item: Extract<AttentionQueueItem, { kind: 'unread_trigger_files' }>
): string[] {
  const count = item.files.length;
  return [
    `${count === 1 ? '1 trigger file does' : `${String(count)} trigger files do`} not read; each starts nothing, and every other binding runs:`,
    ...unreadTriggerFileLines(item.files),
    'check them all: archon trigger check',
  ];
}

/** The install's event files that need its operator, and the read that lists every binding. */
export function eventSourcesLines(
  item: Extract<AttentionQueueItem, { kind: 'event_sources' }>
): string[] {
  return [
    'Event sources or bindings need you; every other one runs, and one that loaded before keeps its last good version:',
    ...unreadTriggerFileLines(item.files),
    'see them all: archon event list, and archon trigger check',
  ];
}
