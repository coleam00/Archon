/**
 * Adding, updating and removing a plugin from the Plugins page: one change at a time, asked
 * again before it runs a stranger's code or deletes files, and what it did said in the
 * installer's own words.
 */
import {
  createContext,
  useContext,
  useEffect,
  useRef,
  useState,
  type ReactElement,
  type ReactNode,
} from 'react';
import { useMayAdminister } from '../lib/use-may-administer';
import * as skill from '../skills';
import type { PluginChange, PluginChanged } from '../skills';
import { invalidate } from '../store/cache';
import { K } from '../store/keys';
import { AdminOnlyNote } from './AdminOnlyNote';

type Outcome = { plugin: string } & ({ changed: PluginChanged } | { error: string });

interface Changes {
  /** Whether this caller may change plugins; the server decides again. */
  may: boolean;
  running: { change: PluginChange; plugin: string } | undefined;
  run(change: PluginChange, plugin: string): Promise<void>;
}
const ChangesContext = createContext<Changes | undefined>(undefined);

export const PLUGIN_BUTTON =
  'shrink-0 rounded-md border border-border bg-surface px-2.5 py-1 text-console-13 text-text-primary transition-colors duration-150 ease-out hover:bg-surface-hover disabled:opacity-50';

/** Lets the buttons below it change plugins, and shows above them what the last change did. */
export function PluginChanges({ children }: { children: ReactNode }): ReactElement {
  const { may, note } = useMayAdminister('change plugins');
  const [running, setRunning] = useState<Changes['running']>();
  const [outcome, setOutcome] = useState<Outcome>();
  const top = useRef<HTMLDivElement>(null);
  // The button may be far down the marketplace, out of sight of what it did.
  useEffect(() => {
    if (outcome) top.current?.scrollIntoView({ block: 'nearest' });
  }, [outcome]);
  const run = async (change: PluginChange, plugin: string): Promise<void> => {
    setRunning({ change, plugin });
    setOutcome(undefined);
    try {
      setOutcome({ plugin, changed: await skill.changePlugin(change, plugin) });
    } catch (error) {
      setOutcome({ plugin, error: error instanceof Error ? error.message : String(error) });
    } finally {
      setRunning(undefined);
      // After a failure too: an interrupted request may still have changed something.
      invalidate(K.plugins);
    }
  };
  return (
    <ChangesContext.Provider value={{ may, running, run }}>
      <AdminOnlyNote note={note} />
      <div ref={top}>{outcome && <OutcomeNote outcome={outcome} />}</div>
      {children}
    </ChangesContext.Provider>
  );
}

function OutcomeNote({ outcome }: { outcome: Outcome }): ReactElement {
  if ('error' in outcome)
    return (
      <p
        role="alert"
        className="whitespace-pre-line rounded-lg border border-error/40 px-4 py-2.5 text-console-13 text-error [overflow-wrap:anywhere]"
      >
        {outcome.plugin} was not changed: {outcome.error}
      </p>
    );
  const { report, needsRestart } = outcome.changed;
  return (
    <div
      role="status"
      className="flex flex-col gap-1 rounded-lg border border-success/40 px-4 py-2.5 text-console-13 text-text-secondary"
    >
      {needsRestart && (
        <p className="font-semibold text-text-primary">Restart Archon for this to take effect.</p>
      )}
      {report.map((line, index) => (
        // The lines are fixed once shown, and two may read the same.
        <p key={index} className="[overflow-wrap:anywhere]">
          {line}
        </p>
      ))}
    </div>
  );
}

const LABELS: Record<PluginChange, { idle: string; busy: string }> = {
  add: { idle: 'Install', busy: 'Installing…' },
  update: { idle: 'Update', busy: 'Updating…' },
  remove: { idle: 'Remove', busy: 'Removing…' },
};

/** Runs one change of `plugin`; nothing for a caller who may not. `confirm` is asked first. */
export function PluginChangeButton({
  change,
  plugin,
  confirm,
}: {
  change: PluginChange;
  plugin: string;
  confirm?: string;
}): ReactElement | null {
  const changes = useContext(ChangesContext);
  const [asking, setAsking] = useState(false);
  if (changes === undefined) throw new Error('PluginChangeButton needs PluginChanges above it');
  const { may, running, run } = changes;
  if (!may) return null;
  const { idle, busy } = LABELS[change];
  const start = (): void => {
    setAsking(false);
    void run(change, plugin);
  };
  if (asking)
    return (
      <div
        role="group"
        aria-label={`Confirm: ${idle.toLowerCase()} ${plugin}`}
        className="flex flex-wrap items-center gap-2 rounded-md border border-warning/40 px-3 py-2"
      >
        <p className="min-w-0 flex-1 basis-60 text-console-13 text-warning">{confirm}</p>
        <button
          type="button"
          onClick={start}
          disabled={running !== undefined}
          className={PLUGIN_BUTTON}
        >
          {idle}
        </button>
        <button
          type="button"
          onClick={() => {
            setAsking(false);
          }}
          className={PLUGIN_BUTTON}
        >
          Cancel
        </button>
      </div>
    );
  const mine = running?.change === change && running.plugin === plugin;
  return (
    <button
      type="button"
      aria-label={`${idle} ${plugin}`}
      disabled={running !== undefined}
      onClick={
        confirm === undefined
          ? start
          : (): void => {
              setAsking(true);
            }
      }
      className={`${PLUGIN_BUTTON} self-start`}
    >
      {mine ? busy : idle}
    </button>
  );
}
