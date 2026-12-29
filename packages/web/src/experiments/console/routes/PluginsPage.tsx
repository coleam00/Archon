/**
 * `/console/plugins`: what this install has, what an update would bring, and what the
 * marketplace lists. It changes nothing: each action is an `archon` command to copy and run
 * on the machine Archon runs on.
 */
import { useEffect, useState, type ReactElement, type ReactNode } from 'react';
import { ReadFailure } from '../components/ReadFailure';
import * as skill from '../skills';
import type { InstalledPlugins, PluginMarketplace } from '../skills';
import { invalidate, useEntity } from '../store/cache';
import { K } from '../store/keys';

type Installed = InstalledPlugins['plugins'][number];
type Update = NonNullable<Installed['update']>;
type Listed = PluginMarketplace['plugins'][number];

export function PluginsPage(): ReactElement {
  const plain = useEntity(K.plugins, () => skill.listPlugins(), { revalidateOnSubscribe: true });
  const updates = useEntity(K.pluginUpdates, () => skill.listPlugins({ updates: true }), {
    revalidateOnSubscribe: true,
  });
  // After a failed check the last answers may be out of date, so none is shown.
  const checked = updates.error === undefined ? updates.data?.plugins : undefined;
  const updateOf = new Map(checked?.map(plugin => [versionKey(plugin), plugin.update]));
  return (
    <section className="flex h-full min-h-0 flex-col">
      <header className="flex items-center gap-4 border-b border-border px-4 py-4 md:px-6">
        <div className="min-w-0 flex-1">
          <h1 className="text-base font-medium text-text-primary">Plugins</h1>
          <p className="text-xs text-text-tertiary">
            Run the commands where Archon runs (in its container, for Docker), then refresh.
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
          <Marketplace installed={plain.data} />
        </Section>
      </div>
    </section>
  );
}

/** An update answer belongs to the version it was asked for, not to one installed since. */
const versionKey = ({ id, tag, commit, folder }: Installed): string =>
  `${id}@${tag ?? ''}#${folder?.digest ?? commit ?? ''}`;

/** What is installed: a tag or a commit, or a folder's files, whose digest is not a commit. */
function versionLabel({ tag, commit, folder }: Installed): string {
  if (folder) return `files ${folder.digest.slice(0, 12)}`;
  return tag ?? commit?.slice(0, 12) ?? '';
}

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
            <Tag>{plugin.kind}</Tag>
            {plugin.folder && <Tag>From a folder</Tag>}
            <span className="font-mono text-console-12 text-text-tertiary">
              {versionLabel(plugin)}
            </span>
          </div>
          {plugin.folder ? (
            <p className="font-mono text-console-12 text-text-tertiary [overflow-wrap:anywhere]">
              {plugin.id} from {plugin.folder.path}
            </p>
          ) : (
            <PluginId id={plugin.id} />
          )}
          <UpdateLine plugin={plugin} update={updateOf(plugin)} checking={checking} />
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
              {plugin ?? kind}
            </span>
            <Tag>{kind}</Tag>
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

function blockedLabel(
  { tag, commit, folder }: Extract<Update, { state: 'blocked' }>,
  installed: Installed['commit']
): string {
  if (folder !== undefined) return "Can't update from the folder";
  return commit === installed
    ? 'The installed version does not accept this Archon'
    : `Can't update to ${tag ?? commit?.slice(0, 12)}`;
}

function UpdateLine({
  plugin: { id, commit },
  update,
  checking,
}: {
  plugin: Installed;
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
            {update.folder === undefined
              ? `An update installs ${update.tag ?? update.commit?.slice(0, 12)}`
              : 'The folder has changed. An update installs its files as they are now'}
          </p>
          <Command command={`archon plugin update ${id}`} />
        </div>
      );
    case 'blocked':
      return (
        <p className="text-console-13 text-warning [overflow-wrap:anywhere]">
          {blockedLabel(update, commit)}: {update.reason}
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

/** How long typing must pause before the server is asked. */
const SEARCH_PAUSE_MS = 250;

/** The marketplace and its search, which the server answers with the rule the CLI uses. */
function Marketplace({ installed }: { installed: InstalledPlugins | undefined }): ReactElement {
  const [query, setQuery] = useState('');
  const [search, setSearch] = useState('');
  useEffect(() => {
    const timer = setTimeout(() => {
      setSearch(query.trim());
    }, SEARCH_PAUSE_MS);
    return (): void => {
      clearTimeout(timer);
    };
  }, [query]);
  const market = useEntity(K.pluginSearch(search), () => skill.listMarketplace(search), {
    revalidateOnSubscribe: true,
  });
  // The last answer stays on screen while the next search is read.
  const [last, setLast] = useState<PluginMarketplace>();
  if (market.data !== undefined && market.data !== last) setLast(market.data);
  const shown = market.data ?? last;
  return (
    <>
      {shown && (
        <p
          role="note"
          className="rounded-lg border border-warning/40 px-4 py-2.5 text-console-13 text-warning"
        >
          {shown.notice}
        </p>
      )}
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
      {market.error && <ReadFailure retry={market.refetch}>{market.error.message}</ReadFailure>}
      {!market.data && !market.error && shown && <Note>Searching…</Note>}
      {shown ? (
        <MarketplaceList plugins={shown.plugins} installed={installed} />
      ) : (
        !market.error && <Note>Loading the marketplace…</Note>
      )}
    </>
  );
}

function byLowerId<T extends { id: string }>(plugins: readonly T[] = []): Map<string, T> {
  return new Map(plugins.map(plugin => [plugin.id.toLowerCase(), plugin]));
}

function MarketplaceList({
  plugins,
  installed,
}: {
  plugins: readonly Listed[];
  installed: InstalledPlugins | undefined;
}): ReactElement {
  if (plugins.length === 0) return <Note>No plugin matches.</Note>;
  const usable = byLowerId(installed?.plugins);
  const broken = byLowerId(installed?.broken);
  return (
    <ul className="grid gap-3 lg:grid-cols-2">
      {plugins.map(plugin => (
        <li
          key={plugin.id}
          className="flex min-w-0 flex-col gap-2 rounded-lg border border-border px-4 py-3"
        >
          <div className="flex flex-wrap items-center gap-2">
            <span className="text-console-14 font-semibold text-text-primary">{plugin.name}</span>
            <Tag>{plugin.kind}</Tag>
            {plugin.official ? <Tag tone="good">Official</Tag> : <Tag tone="warning">Unvetted</Tag>}
            {plugin.archived && <Tag tone="warning">Archived</Tag>}
          </div>
          <PluginId id={plugin.id} />
          <p className="flex-1 text-console-13 text-text-secondary [overflow-wrap:anywhere]">
            {plugin.description}
          </p>
          <InstallLine
            plugin={plugin}
            installed={usable.get(plugin.id.toLowerCase())}
            broken={broken.has(plugin.id.toLowerCase())}
            known={installed !== undefined}
          />
        </li>
      ))}
    </ul>
  );
}

function InstallLine({
  plugin,
  installed,
  broken,
  known,
}: {
  plugin: Listed;
  /** What is installed under the listed id, which can also be a pack from a folder. */
  installed: Installed | undefined;
  broken: boolean;
  /** Whether the installed plugins were read. Until then an install could be refused. */
  known: boolean;
}): ReactElement | null {
  if (!known) return null;
  if (installed?.folder)
    return (
      <Note>
        Not installed: a pack from a folder has this id. To install this one, remove that pack
        first: archon plugin remove {installed.id}
      </Note>
    );
  if (installed) return <Note>Installed</Note>;
  if (broken) return <Note>Installed, but it can't be used: see how to repair it above</Note>;
  if (!plugin.compatible)
    return <Note>Needs Archon {plugin.archon}, which this install is not</Note>;
  return <Command command={plugin.installCommand} />;
}
