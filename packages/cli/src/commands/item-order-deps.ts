import type { OperatorDeps } from '@archon/core/operations/operator-operations';
import type { WorkflowHost } from '@archon/core/workflows/host-store';

/**
 * What `item order` reads and writes from the CLI. `started` prepares the start here, on the
 * host its binding names. The forge plugins are loaded and searched only when an order reads
 * its URL.
 */
export function cliItemOrderDeps(
  host: WorkflowHost,
  started: OperatorDeps['itemOrder']['started']
): OperatorDeps['itemOrder'] {
  return {
    host,
    resolveSubject: async url => {
      const { forgePluginsOnce, resolveSubjectUrl } = await import('@archon/adapters/forge-host');
      const { env } = process;
      return resolveSubjectUrl(url, { plugins: forgePluginsOnce(env), env });
    },
    started,
  };
}
