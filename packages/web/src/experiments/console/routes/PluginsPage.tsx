/**
 * `/console/plugins`: what this install has, what an update would bring, and what the
 * marketplace lists. It changes nothing: each action is an `archon` command to copy and run
 * on the machine Archon runs on.
 */
import { useState, type ReactElement, type ReactNode } from 'react';
import { ReadFailure } from '../components/ReadFailure';
import * as skill from '../skills';
import type { InstalledPlugins, PluginMarketplace } from '../skills';
import { invalidate, useEntity } from '../store/cache';
import { K } from '../store/keys';

type Installed = InstalledPlugins['plugins'][number];
type Update = NonNullable<Installed['update']>;
type Listed = PluginMarketplace['plugins'][number];

const KIND_LABELS: Record<string, string> = {
  'workflow-pack': 'Workflow pack',
  provider: 'Coding agent',
  forge: 'Git host',
  chat: 'Chat platform',
};
/** A kind this console does not know yet keeps its own name. */
const kindLabel = (kind: string): string => KIND_LABELS[kind] ?? kind;

export function PluginsPage(): ReactElement {
  const plain = useEntity(K.plugins, () => skill.listPlugins(), { revalidateOnSubscribe: true });
  const updates = useEntity(K.pluginUpdates, () => skill.listPlugins({ updates: true }), {
    revalidateOnSubscribe: true,
  });
  const market = useEntity(K.pluginMarketplace, skill.listMarketplace, {
    revalidateOnSubscribe: true,
  });
  const updateOf = new Map(
    updates.data?.plugins.map(plugin => [versionKey(plugin), plugin.update])
  );
  return (
    <section className="flex h-full min-h-0 flex-col">
      <header className="flex items-center gap-4 border-b border-border px-4 py-4 md:px-6">
        <div className="min-w-0 flex-1">
          <h1 className="text-base font-medium text-text-primary">Plugins</h1>
          <p className="text-xs text-text-tertiary">
            Run the commands on the machine Archon runs on, then refresh.
          </p>
        </div>
        <button
          type="button"
          onClick={() => {
            invalidate(K.plugins);
            invalidate(K.pluginMarketplace);
          }}
          className={BUTTON}
        >
          Refresh
        </button>
      </header>
      <div className="flex min-h-0 flex-1 flex-col gap-8 overflow-y-auto px-4 pb-10 pt-5 md:px-6">
        <Section title="Installed">
          {plain.error && (
            <ReadFailure retry={plain.refetch}>
              The installed plugins could not be read: {plain.error.message}
            </ReadFailure>
          )}
          {plain.data && updates.error && (
            <ReadFailure retry={updates.refetch}>
              Updates could not be checked: {updates.error.message}
            </ReadFailure>
          )}
          {plain.data ? (
            <InstalledList
              installed={plain.data}
              updateOf={plugin => updateOf.get(versionKey(plugin))}
              checking={updates.error === undefined}
            />
          ) : (
            !plain.error && <Note>Loading the installed plugins…</Note>
          )}
        </Section>
        <Section title="Marketplace">
          {market.error && <ReadFailure retry={market.refetch}>{market.error.message}</ReadFailure>}
          {market.data ? (
            <Marketplace
              plugins={market.data.plugins}
              installed={new Set(plain.data?.plugins.map(({ id }) => id.toLowerCase()))}
            />
          ) : (
            !market.error && <Note>Loading the marketplace…</Note>
          )}
        </Section>
      </div>
    </section>
  );
}

/** An update answer belongs to the version it was asked for, not to one installed since. */
const versionKey = ({ id, tag, commit }: Installed): string => `${id}@${tag ?? ''}#${commit}`;

const BUTTON =
  'shrink-0 rounded-md border border-border bg-surface px-2.5 py-1 text-console-13 text-text-primary transition-colors duration-150 ease-out hover:bg-surface-hover';

function Section({ title, children }: { title: string; children: ReactNode }): ReactElement {
  return (
    <section className="flex flex-col gap-3">
      <h2 className="text-console-14 font-semibold text-text-primary">{title}</h2>
      {children}
    </section>
  );
}

function Note({ children }: { children: ReactNode }): ReactElement {
  return <p className="text-console-13 text-text-tertiary">{children}</p>;
}

function Tag({
  tone = 'plain',
  children,
}: {
  tone?: 'plain' | 'good' | 'warning';
  children: ReactNode;
}): ReactElement {
  const tones = {
    plain: 'border-border text-text-secondary',
    good: 'border-success/40 text-success',
    warning: 'border-warning/40 text-warning',
  };
  return (
    <span
      className={`rounded-md border px-1.5 py-0.5 text-console-11 font-semibold ${tones[tone]}`}
    >
      {children}
    </span>
  );
}

/** A command to run on Archon's machine. Selectable, for a browser that refuses the clipboard. */
function Command({ command }: { command: string }): ReactElement {
  const [copied, setCopied] = useState<'no' | 'yes' | 'failed'>('no');
  const copy = async (): Promise<void> => {
    try {
      // Undefined on a console served over plain HTTP from another machine.
      await navigator.clipboard.writeText(command);
      setCopied('yes');
    } catch {
      setCopied('failed');
    }
  };
  return (
    <div className="flex min-w-0 items-center gap-2">
      <code className="min-w-0 flex-1 select-all rounded-md bg-surface-elevated px-2 py-1 font-mono text-console-12 text-text-secondary [overflow-wrap:anywhere]">
        {command}
      </code>
      <button
        type="button"
        aria-label={`Copy ${command}`}
        onClick={() => void copy()}
        className={BUTTON}
      >
        <span aria-live="polite">
          {{ no: 'Copy', yes: 'Copied', failed: 'Select it to copy' }[copied]}
        </span>
      </button>
    </div>
  );
}

function InstalledList({
  installed: { plugins, broken, configured },
  updateOf,
  checking,
}: {
  installed: InstalledPlugins;
  updateOf: (plugin: Installed) => Update | undefined;
  checking: boolean;
}): ReactElement {
  if (plugins.length + broken.length + configured.length === 0)
    return <Note>No plugins installed. Pick one from the marketplace below.</Note>;
  return (
    <ul className="flex flex-col divide-y divide-border rounded-lg border border-border">
      {plugins.map(plugin => (
        <li key={plugin.id} className="flex flex-col gap-2 px-4 py-3">
          <div className="flex flex-wrap items-center gap-2">
            <span className="text-console-14 font-semibold text-text-primary">{plugin.name}</span>
            <Tag>{kindLabel(plugin.kind)}</Tag>
            <span className="font-mono text-console-12 text-text-tertiary">
              {plugin.tag ?? plugin.commit.slice(0, 12)}
            </span>
          </div>
          <PluginId id={plugin.id} />
          <UpdateLine id={plugin.id} update={updateOf(plugin)} checking={checking} />
        </li>
      ))}
      {broken.map(({ id, message }) => (
        <li key={id} className="flex flex-col gap-1 px-4 py-3">
          <div className="flex flex-wrap items-center gap-2">
            <span className="font-mono text-console-13 text-text-primary">{id}</span>
            <Tag tone="warning">Can't be used</Tag>
          </div>
          <p className="text-console-13 text-text-secondary [overflow-wrap:anywhere]">{message}</p>
        </li>
      ))}
      {configured.map(({ kind, plugin, source, problem }) => (
        <li key={`${kind}:${source ?? ''}`} className="flex flex-col gap-1 px-4 py-3">
          <div className="flex flex-wrap items-center gap-2">
            <span className="text-console-14 font-semibold text-text-primary">
              {plugin ?? kindLabel(kind)}
            </span>
            <Tag>{kindLabel(kind)}</Tag>
            {problem === undefined ? (
              <Tag>From config</Tag>
            ) : (
              <Tag tone="warning">Can't be used</Tag>
            )}
          </div>
          {source !== undefined && (
            <p className="font-mono text-console-12 text-text-tertiary [overflow-wrap:anywhere]">
              {source}
            </p>
          )}
          {problem !== undefined && (
            <p className="text-console-13 text-text-secondary [overflow-wrap:anywhere]">
              {problem}
            </p>
          )}
        </li>
      ))}
    </ul>
  );
}

/** The plugin's id, linked to its repository on GitHub. */
function PluginId({ id }: { id: string }): ReactElement {
  return (
    <a
      href={`https://github.com/${id.split('/').slice(0, 2).join('/')}`}
      target="_blank"
      rel="noreferrer"
      className="self-start font-mono text-console-12 text-text-tertiary hover:text-text-primary hover:underline [overflow-wrap:anywhere]"
    >
      {id}
    </a>
  );
}

function UpdateLine({
  id,
  update,
  checking,
}: {
  id: string;
  update: Update | undefined;
  checking: boolean;
}): ReactElement | null {
  if (update === undefined) return checking ? <Note>Checking for an update…</Note> : null;
  switch (update.state) {
    case 'current':
      return <Note>Up to date</Note>;
    case 'pinned':
      return <Note>Stays at this tag, because it was installed with one</Note>;
    case 'follows-archon':
      return <Note>Updates with Archon</Note>;
    case 'runs-from-source':
      return <Note>Not used: this Archon runs it from its own source</Note>;
    case 'available':
      return (
        <div className="flex flex-col gap-2">
          <p className="text-console-13 text-text-primary">
            An update installs {update.tag ?? update.commit.slice(0, 12)}
          </p>
          <Command command={`archon plugin update ${id}`} />
        </div>
      );
    case 'blocked':
      return (
        <p className="text-console-13 text-warning [overflow-wrap:anywhere]">
          Can't update to {update.tag ?? update.commit.slice(0, 12)}: {update.reason}
        </p>
      );
    case 'unknown':
      return (
        <p className="text-console-13 text-warning [overflow-wrap:anywhere]">
          Couldn't check for an update: {update.reason}
        </p>
      );
  }
}

/** Every word appears somewhere in the plugin's name, id, kind or description. */
function matches(plugin: Listed, query: string): boolean {
  const text = [plugin.name, plugin.id, plugin.kind, kindLabel(plugin.kind), plugin.description]
    .join(' ')
    .toLowerCase();
  return query
    .toLowerCase()
    .split(/\s+/)
    .every(word => text.includes(word));
}

function Marketplace({
  plugins,
  installed,
}: {
  plugins: readonly Listed[];
  installed: ReadonlySet<string>;
}): ReactElement {
  const [query, setQuery] = useState('');
  const shown = plugins.filter(plugin => matches(plugin, query));
  return (
    <>
      <p
        role="note"
        className="rounded-lg border border-warning/40 px-4 py-2.5 text-console-13 text-warning"
      >
        Community plugins are not reviewed by the Archon team. A plugin runs code as the user Archon
        runs as. Read its source before you install it.
      </p>
      <input
        type="search"
        aria-label="Search the marketplace"
        placeholder="Search the marketplace"
        value={query}
        onChange={event => {
          setQuery(event.target.value);
        }}
        className="w-full max-w-md rounded-lg border border-border bg-surface px-3 py-2 text-console-13 text-text-primary placeholder:text-text-tertiary"
      />
      {shown.length === 0 && <Note>No plugin matches.</Note>}
      <ul className="grid gap-3 lg:grid-cols-2">
        {shown.map(plugin => (
          <li
            key={plugin.id}
            className="flex min-w-0 flex-col gap-2 rounded-lg border border-border px-4 py-3"
          >
            <div className="flex flex-wrap items-center gap-2">
              <span className="text-console-14 font-semibold text-text-primary">{plugin.name}</span>
              <Tag>{kindLabel(plugin.kind)}</Tag>
              {plugin.official ? (
                <Tag tone="good">Official</Tag>
              ) : (
                <Tag tone="warning">Unvetted</Tag>
              )}
              {plugin.archived && <Tag tone="warning">Archived</Tag>}
            </div>
            <PluginId id={plugin.id} />
            <p className="flex-1 text-console-13 text-text-secondary [overflow-wrap:anywhere]">
              {plugin.description}
            </p>
            <InstallLine plugin={plugin} installed={installed.has(plugin.id.toLowerCase())} />
          </li>
        ))}
      </ul>
    </>
  );
}

function InstallLine({ plugin, installed }: { plugin: Listed; installed: boolean }): ReactElement {
  if (installed) return <Note>Installed</Note>;
  if (!plugin.compatible)
    return <Note>Needs Archon {plugin.archon}, which this install is not</Note>;
  return <Command command={plugin.installCommand} />;
}
