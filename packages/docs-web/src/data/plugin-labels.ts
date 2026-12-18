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

export const UNVETTED_NOTICE =
  'Community plugins are not reviewed by the Archon team. A plugin runs code as your user. Read its source before you install it.';
export const OFFICIAL_NOTICE = 'Published or maintained by the Archon team.';
