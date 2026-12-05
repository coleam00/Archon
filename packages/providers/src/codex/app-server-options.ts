import type { CodexLogin } from './login';
import type { CodexConfig } from './turn-params';
import { codexGatewayArgs } from './gateway';

export function appServerArgs(
  login: CodexLogin | undefined,
  nodePlugins: readonly string[] | undefined,
  gateway: CodexConfig,
  modelCatalogPath?: string
) {
  return [
    // A request credential never replaces the user's native auth store.
    ...(login || gateway.model_provider ? ['-c', 'cli_auth_credentials_store="ephemeral"'] : []),
    // Inventory must see named plugins even when disabled globally; the thread scopes them.
    ...(nodePlugins?.length ? ['-c', 'features.plugins=true'] : []),
    ...(modelCatalogPath ? ['-c', `model_catalog_json=${JSON.stringify(modelCatalogPath)}`] : []),
    ...codexGatewayArgs(gateway),
  ];
}
