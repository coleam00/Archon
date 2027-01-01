/**
 * The pause between the short transactions of a long cleanup. Live runs, and on SQLite other
 * processes, write in it instead of waiting for the whole cleanup.
 */
const WRITE_PAUSE_MS = 50;

export function pauseBetweenWrites(): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, WRITE_PAUSE_MS));
}
