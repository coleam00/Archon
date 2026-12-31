/** The attention watch over an engine whose first read never returns, as its own process. */
import type { CliReaders } from '../../utils/command-host';
import { workflowAttentionWatch } from '../workflow-attention';

const host = {
  engine: {
    watchAttention: () => {
      process.stdout.write('reading hangs\n');
      return new Promise(() => undefined);
    },
  },
} as unknown as CliReaders;

await workflowAttentionWatch(host, process.cwd(), { all: true, labels: [] }, {});
