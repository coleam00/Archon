/**
 * `archon workflow artifacts` and plain `archon workflow logs`: the CLI's part in the
 * `runArtifacts` and `runLog` operations. It resolves a short id, and prints a file as the exact
 * bytes it holds. Following or rendering a log is a command mode of its own (`workflowLogsCommand`).
 */
import type { ResultOf } from '@archon/core/operations/operation';
import type { runFilesOperationEntries } from '@archon/core/operations/run-files-operations';
import type { CliReaders } from '../utils/command-host';
import type { OperationCallText, OperationHost } from './operator-operations';
import { fullRunId } from './run-target';

type RunArtifacts = (typeof runFilesOperationEntries)['runArtifacts'];
type RunLog = (typeof runFilesOperationEntries)['runLog'];

/** The bytes a part of a file holds. */
const bytesOf = ({ encoding, content }: Pick<ResultOf<RunLog>, 'encoding' | 'content'>): Buffer =>
  Buffer.from(content ?? '', encoding === 'base64' ? 'base64' : 'utf-8');

export const RUN_FILES_TEXT: {
  [Name in keyof typeof runFilesOperationEntries]: OperationCallText<
    (typeof runFilesOperationEntries)[Name]
  >;
} = {
  runArtifacts: {
    text: async result => {
      if (result.kind === 'file') return bytesOf(result);
      const { runId, artifactsDir, files, unreadable } = result;
      const lines = [
        `Artifacts for run ${runId} (${artifactsDir}):`,
        ...(files.length === 0 ? ['  No artifact files.'] : []),
        ...files.map(({ path }) => `  - ${path}`),
        ...unreadable.map(path => `  Unreadable: ${path === '' ? '$ARTIFACTS_DIR' : path}`),
      ];
      // As bytes: a long list would be cut in a pipe.
      return Buffer.from(`${lines.join('\n')}\n`);
    },
  },
  runLog: { text: async result => bytesOf(result) },
};

export const runArtifactsHost = (host: CliReaders, cwd: string): OperationHost<RunArtifacts> => ({
  input: async input => ({
    ...input,
    run: await fullRunId(host, 'workflow artifacts', input.run, cwd),
  }),
});

export const runLogHost = (host: CliReaders, cwd: string): OperationHost<RunLog> => ({
  input: async input => ({
    ...input,
    run: await fullRunId(host, 'workflow logs', input.run, cwd),
  }),
});
