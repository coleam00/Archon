import { RunPreflightRefusedError } from '@archon/workflows/run-preflight-refusal';

/**
 * A start that cannot run as it is asked for, whenever it is prepared: what the workflow, the
 * project or the start itself says has to change first. Its preparation is refused at once, where
 * an error of no known class is tried again (`mayPassOnRetry`).
 */
export class StartRefusedError extends RunPreflightRefusedError {
  override name = 'StartRefusedError';
}
