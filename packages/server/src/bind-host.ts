import { isApiGateEnabled } from './auth/config';

/** Why the server binds the address it does. */
export type BindHostReason = 'host-env' | 'api-gated' | 'default';

export interface BindHost {
  hostname: string;
  reason: BindHostReason;
  /** True when only this machine can reach the address. */
  loopbackOnly: boolean;
}

function isLoopbackHost(hostname: string): boolean {
  return hostname === '127.0.0.1' || hostname === 'localhost' || hostname === '::1';
}

/**
 * The one owner of the address the HTTP server binds: `HOST` when set and non-empty,
 * else every interface when web login gates the API (`isApiGateEnabled`), else loopback.
 * Login UI alone (`ARCHON_WEB_AUTH_REQUIRED=false`) leaves the API open, so it binds loopback. An install with
 * no login runs agents and shell commands for whoever reaches its port, so it stays
 * on its own machine unless the operator sets `HOST`. The Docker image sets
 * `HOST=0.0.0.0`, because a container is reached through its own interface.
 *
 * The worktree port probe takes this hostname too: port availability is per-interface.
 */
export function resolveBindHost(env: NodeJS.ProcessEnv = process.env): BindHost {
  if (env.HOST) return bindHost(env.HOST, 'host-env');
  if (isApiGateEnabled(env)) return bindHost('0.0.0.0', 'api-gated');
  return bindHost('127.0.0.1', 'default');
}

function bindHost(hostname: string, reason: BindHostReason): BindHost {
  return { hostname, reason, loopbackOnly: isLoopbackHost(hostname) };
}
