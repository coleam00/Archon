/**
 * The notices a dry run's executed code emits. They are checked as a run's are and kept in
 * one file of the simulation's scratch, so nothing reaches the store or a watcher.
 */
import { appendFile, readFile } from 'node:fs/promises';
import {
  admitWorkflowNotice,
  workflowNoticeDataSchema,
  type WorkflowNoticeData,
  type WorkflowNoticeInput,
  type WorkflowNoticeReceipt,
} from '../workflow-notice';

export async function recordDryRunNotice(
  noticesFile: string,
  input: WorkflowNoticeInput
): Promise<WorkflowNoticeReceipt> {
  const { data, receipt } = await admitWorkflowNotice(
    input,
    async () => (await readDryRunNotices(noticesFile)).length
  );
  await appendFile(noticesFile, `${JSON.stringify(data)}\n`);
  return receipt;
}

/** The notices recorded so far, in order; none when no code emitted one. */
export async function readDryRunNotices(noticesFile: string): Promise<WorkflowNoticeData[]> {
  let text: string;
  try {
    text = await readFile(noticesFile, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }
  return text
    .split('\n')
    .filter(line => line !== '')
    .map(line => workflowNoticeDataSchema.parse(JSON.parse(line)));
}
