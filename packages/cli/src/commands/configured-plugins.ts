/** The plugins the install's config runs from a command, for `archon plugin list` and `archon doctor`. */

/** Never carries `args`, which can hold a secret. `source` names the config file and the entry. */
export type ConfiguredPlugin = { source: string } & (
  | { plugin: string; command: string }
  | { problem: string }
);

/** `forge.plugins`, and the `forge.hosts` entries with their own command. Throws on an invalid `forge:` block. */
export async function configuredForgePlugins(configPath: string): Promise<ConfiguredPlugin[]> {
  const [{ parseForgePluginConfig, shownKey }, { readForgeBlock }] = await Promise.all([
    import('@archon/forge/plugin-config'),
    import('@archon/core/config/config-file'),
  ]);
  const { plugins, hosts } = parseForgePluginConfig(await readForgeBlock(configPath), configPath);
  return [
    ...plugins.map(({ plugin, command }, index) => ({
      source: `forge.plugins.${index} in '${configPath}'`,
      plugin,
      command,
    })),
    ...Object.entries(hosts).flatMap(([host, entry]) =>
      typeof entry === 'string' || entry.command === undefined
        ? []
        : [
            {
              source: `forge.hosts.${shownKey(host)} in '${configPath}'`,
              plugin: entry.plugin,
              command: entry.command,
            },
          ]
    ),
  ];
}

/** `chat.plugins`, each judged as the server judges it before it starts the command. */
export async function configuredChatPlugins(
  configPath: string,
  pluginsDir: string
): Promise<ConfiguredPlugin[]> {
  const { readConfiguredChatPlugins } = await import(
    '@archon/core/platforms/configured-chat-plugins'
  );
  return (await readConfiguredChatPlugins(configPath, pluginsDir)).map(configured =>
    configured.kind === 'usable'
      ? { source: configured.source, plugin: configured.plugin, command: configured.argv[0] }
      : { source: configured.source, problem: configured.reason }
  );
}
