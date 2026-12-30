import type { ReleasePlatform } from '@archon/plugin-manifest/release';
import type { ListedPlugin } from './plugins';

type Kind = ListedPlugin['manifest']['kind'];

/** How each plugin kind is named on the marketplace. */
const KIND_LABELS: Record<Kind, string> = {
  'workflow-pack': 'Workflow pack',
  provider: 'Provider',
  forge: 'Forge',
  chat: 'Chat',
};

export const kindLabel = (kind: Kind): string => KIND_LABELS[kind];

/** The kinds present in `plugins`, in the order the labels are declared. */
export function kindsIn(plugins: readonly ListedPlugin[]): Kind[] {
  const present = new Set(plugins.map(plugin => plugin.manifest.kind));
  return (Object.keys(KIND_LABELS) as Kind[]).filter(kind => present.has(kind));
}

/** `1 install`, `1,204 installs`. */
export const installsLabel = (installs: number): string =>
  `${installs.toLocaleString('en-US')} ${installs === 1 ? 'install' : 'installs'}`;

const PLATFORM_LABELS: Record<ReleasePlatform, string> = {
  'darwin-arm64': 'macOS (Apple silicon)',
  'darwin-x64': 'macOS (Intel)',
  'linux-arm64': 'Linux (ARM)',
  'linux-x64': 'Linux (x64)',
  'windows-arm64': 'Windows (ARM)',
  'windows-x64': 'Windows (x64)',
};

export const platformsLabel = (platforms: readonly ReleasePlatform[]): string =>
  platforms.map(platform => PLATFORM_LABELS[platform]).join(', ');

export const OFFICIAL_NOTICE = 'Published or maintained by the Archon team.';

/** The next step after `archon plugin add`, by kind, with the guide that explains it. */
export function nextStep({ id, manifest }: Pick<ListedPlugin, 'id' | 'manifest'>): {
  text: string;
  command: string;
  guide: string;
} {
  switch (manifest.kind) {
    case 'workflow-pack': {
      const names = Object.keys(manifest.entrypoints);
      const workflow = names.length === 1 ? names[0] : '<workflow>';
      return {
        text:
          names.length === 1
            ? 'Run its workflow on a project:'
            : `Run one of its ${names.length} workflows, named under Details, on a project:`,
        command: `archon workflow run --workflow ${id.split('/')[0]}/${manifest.name}:${workflow} --project <project>`,
        guide: '/guides/workflow-packs/#use-a-pack-someone-published',
      };
    }
    case 'provider':
      return {
        text: 'Restart a running server, then name the provider in a workflow:',
        // The executable's suffix is the provider id; an install refuses any other.
        command: `provider: ${manifest.executable.replace(/^archon-provider-/, '')}`,
        guide: '/contributing/adding-a-community-provider/#publish-and-install',
      };
    case 'forge':
      return {
        text: 'Check that Archon finds it for your Git host and has a credential:',
        command: `archon forge check --data '{"host":"<host>","operations":["pr.view"]}'`,
        guide: '/reference/forge/#check-forge-access-before-a-run-spends',
      };
    case 'chat':
      return {
        text: "Set the credentials its README names in the server's environment, then restart the server:",
        command: 'archon serve',
        guide: '/contributing/writing-a-chat-plugin/#publish-it',
      };
  }
}
