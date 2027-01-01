import { readForgeBlock } from '@archon/core/config/config-file';
import { randomUUID } from 'node:crypto';
import type { ForgeRequest, ForgeResponse, RepoRef } from '@archon/forge';
import { dispatchForge, type GitHubAppForHost, neededCapabilities } from '@archon/forge/dispatch';
import { type HostForgeOptions, keptForgeConfig } from '@archon/forge/host-plugins';
import { getArchonHome, getForgeReadCachePath } from '@archon/paths/archon-paths';
import type { SourceForgeReader } from '@archon/workflows/webhook-source-plugin';

/** A forge read that failed, with the forge's error kind. */
export class SourceForgeReadError extends Error {
  constructor(
    readonly kind: string,
    message: string
  ) {
    super(message);
    this.name = 'SourceForgeReadError';
  }
}

/** One dispatch inside a read: the forge's answer when it is ok; otherwise it throws. */
type ForgeCall = (request: ForgeRequest) => Promise<ForgeResponse & { ok: true }>;

/**
 * The forge reads a source plugin makes while it observes, through the forge as
 * `archon forge` reaches it: the `forge:` block of the Archon config, the installed plugins
 * and, from a source checkout, the bundled GitHub plugin. The source plugin holds no
 * credential: each read takes the host's, `credentialEnv`, then the machine's `gh` login, then
 * `githubApp`, the install's GitHub App. The config is kept (`keptForgeConfig`): a remote or
 * repository host whose read failed, including a remote no plugin claims, reads it again
 * next time, so a fixed config is picked up without a restart. A freshly read config is
 * kept only once a whole read with it works, the resolve and the credentialed read together.
 *
 * These reads decide no write, so this is the one caller that gives `dispatchForge` a
 * `readCacheDir`: a pass that finds nothing changed then need not spend the forge's quota.
 */
export function hostSourceForgeReader(
  githubApp: GitHubAppForHost | undefined,
  env: NodeJS.ProcessEnv = process.env,
  credentialEnv: NodeJS.ProcessEnv = env
): SourceForgeReader {
  const use = keptForgeConfig(env, { readConfig: readForgeBlock, credentialEnv, githubApp });
  const readCacheDir = getForgeReadCachePath(getArchonHome(env));
  const call = async (
    options: HostForgeOptions,
    request: ForgeRequest
  ): Promise<ForgeResponse & { ok: true }> => {
    const { response, plugin } = await dispatchForge(request, { ...options, readCacheDir });
    if (response.ok) return response;
    const { kind, message } = response.error;
    // A plugin installed before an operation existed refuses it; say how to get past that.
    if (kind === 'unsupported_op' && plugin !== null)
      throw new SourceForgeReadError(
        kind,
        `${message}. Update plugin ${plugin.name} (installed ${plugin.version}) with \`archon plugin update\`; \`archon forge check\` with operations ${JSON.stringify(neededCapabilities(request).map(({ capability }) => capability))} confirms it`
      );
    throw new SourceForgeReadError(kind, message);
  };
  /**
   * One read about `target`, the remote or repository host it asks about: its `steps` all
   * dispatch on one config, and any that fails fails the whole read.
   */
  const read = (
    target: string,
    steps: (call: ForgeCall) => Promise<ForgeResponse & { ok: true }>
  ): Promise<ForgeResponse & { ok: true }> =>
    use(target, options => steps(request => call(options, request)));
  const repoOf = async (forge: ForgeCall, remote: string): Promise<RepoRef> => {
    const resolved = await forge({ operationId: randomUUID(), op: 'resolve', remote });
    if (resolved.result.op !== 'resolve' || resolved.result.value.kind !== 'resolved')
      throw new SourceForgeReadError('no_plugin_for_host', 'The remote names no forge');
    return resolved.result.value.repo;
  };
  const commitChecksAt = async (
    remote: string,
    at: Extract<ForgeRequest, { op: 'checks.commit' }>['at']
  ) => {
    const checks = await read(remote, async forge =>
      forge({
        operationId: randomUUID(),
        op: 'checks.commit',
        repo: await repoOf(forge, remote),
        at,
      })
    );
    if (checks.result.op !== 'checks.commit')
      throw new SourceForgeReadError('invalid_response', 'The forge answered another operation');
    return checks.result.value;
  };
  return {
    async prReviews({ remote, number }) {
      const reviews = await read(remote, async forge =>
        forge({
          operationId: randomUUID(),
          op: 'pr.reviews',
          ref: { repo: await repoOf(forge, remote), number },
        })
      );
      if (reviews.result.op !== 'pr.reviews')
        throw new SourceForgeReadError('invalid_response', 'The forge answered another operation');
      return reviews.result.value;
    },
    async prChecks({ remote, number, revision }) {
      const checks = await read(remote, async forge =>
        forge({
          operationId: randomUUID(),
          op: 'checks.state',
          ref: { repo: await repoOf(forge, remote), number },
          revision,
        })
      );
      if (checks.result.op !== 'checks.state')
        throw new SourceForgeReadError('invalid_response', 'The forge answered another operation');
      return checks.result.value;
    },
    commitChecks: ({ remote, revision }) => commitChecksAt(remote, { kind: 'revision', revision }),
    branchChecks: ({ remote, branch, sinceCommit }) =>
      commitChecksAt(remote, { kind: 'branch', name: branch, sinceCommit }),
    // A label binding names its repository, not a remote, so these need no resolve.
    async issuesWithLabel({ repo, label }) {
      const listed = await read(repo.host, forge =>
        forge({
          operationId: randomUUID(),
          op: 'workitem.list',
          repo,
          label,
        })
      );
      if (listed.result.op !== 'workitem.list')
        throw new SourceForgeReadError('invalid_response', 'The forge answered another operation');
      return listed.result.value;
    },
    async labelAdded({ repo, kind, number, label }) {
      const added = await read(repo.host, forge =>
        forge({
          operationId: randomUUID(),
          op: 'workitem.label.added',
          subject: { kind, ref: { repo, number } },
          name: label,
        })
      );
      if (added.result.op !== 'workitem.label.added')
        throw new SourceForgeReadError('invalid_response', 'The forge answered another operation');
      return added.result.value;
    },
    async issuesOpened({ repo, since }) {
      const opened = await read(repo.host, forge =>
        forge({
          operationId: randomUUID(),
          op: 'workitem.opened',
          repo,
          since,
        })
      );
      if (opened.result.op !== 'workitem.opened')
        throw new SourceForgeReadError('invalid_response', 'The forge answered another operation');
      return opened.result.value;
    },
  };
}
