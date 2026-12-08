import { readForgeBlock } from '@archon/core/config/config-file';
import { randomUUID } from 'node:crypto';
import type { ForgeRequest, ForgeResponse, RepoRef } from '@archon/forge';
import { dispatchForge } from '@archon/forge/dispatch';
import { keptForgeConfig } from '@archon/forge/host-plugins';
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

/**
 * The forge reads a source plugin makes while it observes, through the forge as
 * `archon forge` reaches it: the `forge:` block of the Archon config, the installed plugins
 * and, from a source checkout, the bundled GitHub plugin. The plugin holds no credential;
 * the operator's forge plugin does. The config is kept (`keptForgeConfig`): a remote or
 * repository host whose read failed reads it again next time, so a fixed config is picked up
 * without a restart.
 */
export function hostSourceForgeReader(
  env: NodeJS.ProcessEnv = process.env,
  credentialEnv: NodeJS.ProcessEnv = env
): SourceForgeReader {
  const use = keptForgeConfig(env, { readConfig: readForgeBlock, credentialEnv });
  /** `target` is the remote or repository host the read is about. */
  const read = async (
    target: string,
    request: ForgeRequest
  ): Promise<ForgeResponse & { ok: true }> => {
    const { response, plugin } = await use(
      target,
      options => dispatchForge(request, options),
      dispatched => dispatched.response.ok
    );
    if (response.ok) return response;
    const { kind, message } = response.error;
    // A plugin installed before an operation existed refuses it; say how to get past that.
    if (kind === 'unsupported_op' && plugin !== null)
      throw new SourceForgeReadError(
        kind,
        `${message}. Update plugin ${plugin.name} (installed ${plugin.version}) with \`archon plugin update\`; \`archon forge check\` with operations ["${request.op}"] confirms it`
      );
    throw new SourceForgeReadError(kind, message);
  };
  const repoOf = async (remote: string): Promise<RepoRef> => {
    const resolved = await read(remote, { operationId: randomUUID(), op: 'resolve', remote });
    if (resolved.result.op !== 'resolve' || resolved.result.value.kind !== 'resolved')
      throw new SourceForgeReadError('no_plugin_for_host', 'The remote names no forge');
    return resolved.result.value.repo;
  };
  return {
    async prReviews({ remote, number }) {
      const reviews = await read(remote, {
        operationId: randomUUID(),
        op: 'pr.reviews',
        ref: { repo: await repoOf(remote), number },
      });
      if (reviews.result.op !== 'pr.reviews')
        throw new SourceForgeReadError('invalid_response', 'The forge answered another operation');
      return reviews.result.value;
    },
    async prChecks({ remote, number, revision }) {
      const checks = await read(remote, {
        operationId: randomUUID(),
        op: 'checks.state',
        ref: { repo: await repoOf(remote), number },
        revision,
      });
      if (checks.result.op !== 'checks.state')
        throw new SourceForgeReadError('invalid_response', 'The forge answered another operation');
      return checks.result.value;
    },
    async commitChecks({ remote, revision }) {
      const checks = await read(remote, {
        operationId: randomUUID(),
        op: 'checks.commit',
        repo: await repoOf(remote),
        at: { kind: 'revision', revision },
      });
      if (checks.result.op !== 'checks.commit')
        throw new SourceForgeReadError('invalid_response', 'The forge answered another operation');
      return checks.result.value;
    },
    // A label binding names its repository, not a remote, so these need no resolve.
    async issuesWithLabel({ repo, label }) {
      const listed = await read(repo.host, {
        operationId: randomUUID(),
        op: 'workitem.list',
        repo,
        label,
      });
      if (listed.result.op !== 'workitem.list')
        throw new SourceForgeReadError('invalid_response', 'The forge answered another operation');
      return listed.result.value;
    },
    async labelAdded({ repo, kind, number, label }) {
      const added = await read(repo.host, {
        operationId: randomUUID(),
        op: 'workitem.label.added',
        subject: { kind, ref: { repo, number } },
        name: label,
      });
      if (added.result.op !== 'workitem.label.added')
        throw new SourceForgeReadError('invalid_response', 'The forge answered another operation');
      return added.result.value;
    },
    async issuesOpened({ repo, since }) {
      const opened = await read(repo.host, {
        operationId: randomUUID(),
        op: 'workitem.opened',
        repo,
        since,
      });
      if (opened.result.op !== 'workitem.opened')
        throw new SourceForgeReadError('invalid_response', 'The forge answered another operation');
      return opened.result.value;
    },
  };
}
