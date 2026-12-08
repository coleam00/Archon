import type { ReactElement } from 'react';
import { CircleDot, Globe, Terminal, Hash, Send, MessageCircle, GitBranch } from 'lucide-react';

// Labels and icons for the platforms Archon has shipped, including the retired telegram and
// discord adapters, whose runs stay readable. Any other platform id (a chat plugin's own id)
// shows as recorded, with a neutral icon that does not pass for a known one.
const KNOWN_ORIGINS = new Map<string, { label: string; icon: ReactElement }>([
  ['web', { label: 'Web', icon: <Globe className="h-3 w-3" /> }],
  ['cli', { label: 'CLI', icon: <Terminal className="h-3 w-3" /> }],
  ['slack', { label: 'Slack', icon: <Hash className="h-3 w-3" /> }],
  ['telegram', { label: 'Telegram', icon: <Send className="h-3 w-3" /> }],
  ['discord', { label: 'Discord', icon: <MessageCircle className="h-3 w-3" /> }],
  ['github', { label: 'GitHub', icon: <GitBranch className="h-3 w-3" /> }],
]);

/** Compact monochrome pill. Never ALL-CAPS, never suffixed. Null shows '—' with no icon. */
export function OriginBadge({ origin }: { origin: string | null }): ReactElement {
  const known = origin === null ? undefined : KNOWN_ORIGINS.get(origin);
  const label = origin === null ? '—' : (known?.label ?? origin);
  const icon = origin === null ? null : (known?.icon ?? <CircleDot className="h-3 w-3" />);
  return (
    <span
      className="inline-flex items-center gap-1 rounded border border-border px-1.5 py-0.5 font-mono text-console-10 text-text-secondary"
      title={`Origin: ${label}`}
    >
      {icon}
      {label}
    </span>
  );
}
