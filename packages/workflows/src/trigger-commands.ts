/** How the `archon trigger` commands other texts name are spelled on the CLI. */
import { MAX_LISTED_START_RECEIPTS } from './schemas/start-receipt-limit';

/**
 * `archon trigger retry-hand-off`: a stopped item's end, handed on to the trigger files that did
 * not read when its run completed, by the ref attention lists the item under.
 */
export function retryHandOffCommand(ref: string): string {
  return `archon trigger retry-hand-off --ref ${ref}`;
}

/** `archon trigger list` with as many receipts as it prints; without `--limit` it prints far fewer. */
export function latestReceiptsCommand(): string {
  return `archon trigger list --limit ${String(MAX_LISTED_START_RECEIPTS)}`;
}

/** `archon trigger drain`: prepare and admit what waits on a host now. */
export function drainCommand(hostId: string): string {
  return `archon trigger drain --host ${hostId}`;
}
