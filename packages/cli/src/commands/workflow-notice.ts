/**
 * `archon workflow notice`: a node of a run says what the run did, for whoever watches
 * the attention stream at the notices level. It is valid only inside a workflow node:
 * the engine names the run and node in the node's environment, as it does for `state`. In a
 * dry run the notice goes to the simulation, which lists it, and the store is not touched.
 */
import type { CliCommandHost } from '../utils/command-host';
import { parseAttentionLabelPairs } from '@archon/workflows/attention-query';
import { recordDryRunNotice } from '@archon/workflows/dry-run/notices';
import {
  WorkflowNoticeRefusedError,
  type WorkflowNoticeReceipt,
} from '@archon/workflows/workflow-notice';
import { readCallingNode, readCallingSimulation } from '../utils/calling-node';
import { writeJsonLine } from '../utils/stdout';
import type { PlainExit } from '../utils/exit-codes';

async function emit(
  host: Pick<CliCommandHost, 'deps' | 'writers'>,
  text: string,
  labels: readonly string[],
  env: NodeJS.ProcessEnv
): Promise<{ receipt: WorkflowNoticeReceipt; recorded: boolean }> {
  const runId = env.WORKFLOW_ID;
  if (!runId)
    throw new Error(
      'workflow notice runs inside a workflow node: WORKFLOW_ID is not set. A notice is what a run says it did.'
    );
  const { nodePath } = readCallingNode(runId, env);
  const notice = { runId, node: nodePath, text, labels: parseAttentionLabelPairs(labels) };
  const simulation = readCallingSimulation(runId, env);
  if (simulation !== undefined)
    return {
      receipt: await recordDryRunNotice(simulation.noticesFile, notice),
      recorded: false,
    };
  if ((await host.deps.store.getWorkflowRun(runId)) === null)
    throw new Error(`This install's store does not know run ${runId}.`);
  return { receipt: await host.writers.emitWorkflowNotice(notice), recorded: true };
}

export async function workflowNoticeCommand(
  host: Pick<CliCommandHost, 'deps' | 'writers'>,
  text: string,
  labels: readonly string[],
  json: boolean | undefined,
  env: NodeJS.ProcessEnv = process.env
): Promise<PlainExit> {
  try {
    const { receipt, recorded } = await emit(host, text, labels, env);
    if (json) await writeJsonLine({ ok: true, action: 'notice', ...receipt });
    else
      console.log(
        `${recorded ? 'Notice recorded' : 'Dry run: notice listed, not recorded'} (${String(receipt.count)} of ${String(receipt.limit)} for this run).`
      );
    return 0;
  } catch (error) {
    // No message here repeats the notice text.
    const message = error instanceof Error ? error.message : String(error);
    const reason = error instanceof WorkflowNoticeRefusedError ? { reason: error.reason } : {};
    if (json) await writeJsonLine({ ok: false, action: 'notice', error: message, ...reason });
    else console.error(`Error: ${message}`);
    return 1;
  }
}
