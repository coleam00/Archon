import type { WorkflowHost } from '@archon/core/workflows/host-store';
import { requestEndTurn } from '@archon/core/operations/end-turn';

import { writeJsonLine } from '../utils/stdout';
import { resolveRunIdArg } from './workflow-shared';

const REFUSALS = {
  not_found: 'Workflow run not found',
  not_running: 'Run is not running; end-turn is only available for running runs',
  unreadable_attention: 'Run attention is unreadable. Inspect it with archon workflow get',
  nothing_stalled:
    'Run has no stalled tools or background work to end. Inspect it with archon workflow get',
  stalls_changed:
    'The stalled tools changed since this request was prepared. Inspect them with archon workflow get and retry',
} as const;

export async function workflowEndTurnCommand(
  host: WorkflowHost,
  runIdArg: string,
  json = false,
  cwd?: string
): Promise<number> {
  let runId = runIdArg;
  try {
    runId = await resolveRunIdArg(host, runIdArg, cwd);
    const result = await requestEndTurn(host.deps.store, runId);
    if (result.kind === 'refused') {
      const refusal = result.reason;
      const error = `${REFUSALS[refusal]}: ${runId}`;
      if (json) await writeJsonLine({ ok: false, runId, action: 'end_turn', error: refusal });
      else console.error(error);
      return 1;
    }
    const { nodes } = result;
    if (json) {
      await writeJsonLine({ ok: true, runId, action: 'end_turn', requestRecorded: true, nodes });
    } else {
      console.log(
        `Recorded an end-turn request for ${nodes.join(', ')}. A live owner ends the observed stall if it is still active at its next status check. Use archon workflow wait ${runId} to check progress or detect owner_lost.`
      );
    }
    return 0;
  } catch (error) {
    if (!json) throw error;
    await writeJsonLine({
      ok: false,
      runId,
      action: 'end_turn',
      error: error instanceof Error ? error.message : String(error),
    });
    return 1;
  }
}
