import { hostGitHubApp } from '@archon/core/github-auth/process-app';
import { forgePluginsOnce, type ForgeHostOptions } from '@archon/adapters/forge-host';

let plugins: ReturnType<typeof forgePluginsOnce> | undefined;

/**
 * How this server's forge reads reach their plugins: one plugin search for all of them
 * (`forgePluginsOnce`), made on the first read, so loading a route reads nothing, not even the
 * home.
 */
export const serverForgeOptions: ForgeHostOptions = {
  plugins: () => (plugins ??= forgePluginsOnce(process.env))(),
  env: process.env,
  githubApp: hostGitHubApp,
};
