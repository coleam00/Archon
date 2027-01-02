/**
 * Is a pack wired on this install? The page reads the pack graph and shows what the pack
 * declares against what the install has: the bindings between stages that are registered,
 * missing or left over, the bindings work enters by, and the model each stage's roles run on.
 *
 * Every row is the engine's own data and no pack is named. A check with no server read yet
 * (forge operations, versions) is not drawn.
 */
import { useState, type ReactElement } from 'react';
import { Link, useParams } from 'react-router';
import * as skill from '../skills';
import { relativeTime } from '../lib/format';
import {
  type EventList,
  getObserving,
  getPackGraph,
  listEvents,
  type Observing,
  type PackGraph,
} from '../skills/items';
import {
  listCapacity,
  setCapacity,
  type CapacityListResult,
  type CapacitySetResult,
} from '../skills/capacity';
import { useProviders } from '../lib/use-providers';
import { invalidate, useEntity } from '../store/cache';
import { K } from '../store/keys';
import { projectPath } from '../primitives/run';
import { stageModels } from './pack-setup-roles';

type Arrow = PackGraph['arrows'][number];

/** An arrow in the pack's own words: the stage and what ended it, then the stage it starts. */
function arrowText({ from, to }: Arrow): string {
  const cause =
    'outcome' in from
      ? `ends ${from.outcome}`
      : 'limit' in from
        ? `uses up limit ${from.limit}`
        : `asks ${from.settled}${from.option === undefined ? '' : ` with ${from.option}`}`;
  return `${from.stage} ${cause} → ${to}`;
}

/** The trigger file that registers an arrow; an arrow that is not active has none. */
const installedOf = (arrow: Arrow): { file: string; problems: string[] } | null =>
  arrow.active ? arrow.installed : null;

/** The arrows the pack declares that no trigger file registers, the files no declaration
 * matches, and every problem a registered or declared arrow reports. */
export function bindingState(graph: Pick<PackGraph, 'arrows'>): {
  declared: number;
  registered: number;
  missing: Arrow[];
  leftOver: Arrow[];
  problems: { arrow: Arrow; problem: string }[];
} {
  const declared = graph.arrows.filter(arrow => arrow.declared !== null);
  return {
    declared: declared.length,
    registered: declared.filter(arrow => arrow.active).length,
    missing: declared.filter(arrow => !arrow.active),
    leftOver: graph.arrows.filter(arrow => arrow.declared === null),
    problems: graph.arrows.flatMap(arrow =>
      [...(arrow.declared?.problems ?? []), ...(installedOf(arrow)?.problems ?? [])].map(
        problem => ({
          arrow,
          problem,
        })
      )
    ),
  };
}

function ArrowList({ kind, arrows }: { kind: string; arrows: Arrow[] }): ReactElement | null {
  if (arrows.length === 0) return null;
  return (
    <ul data-arrows={kind} className="mt-2 flex flex-col gap-1 text-console-12 text-text-secondary">
      {arrows.map(arrow => (
        <li key={`${arrowText(arrow)}|${installedOf(arrow)?.file ?? ''}`}>
          <span className="font-mono">{arrowText(arrow)}</span>
          {installedOf(arrow) === null ? '' : ` (${installedOf(arrow)?.file ?? ''})`}
        </li>
      ))}
    </ul>
  );
}

/**
 * Whether a run can find a provider: the install's default, and whether it is one of the
 * providers registered here. Without a default, a stage that names no provider is refused
 * when it starts.
 */
export function providerState(
  defaultProvider: string | undefined,
  registered: readonly string[]
): { ok: boolean; provider: string | null; registered: readonly string[] } {
  const provider = defaultProvider ?? null;
  return { ok: provider !== null && registered.includes(provider), provider, registered };
}

function ProviderCheck(): ReactElement | null {
  const { data: config } = useEntity(K.config, skill.getConfig);
  const { data: providers } = useProviders();
  if (config === undefined || providers === undefined) return null;
  const state = providerState(
    config.config.assistant,
    providers.map(provider => provider.id)
  );
  return (
    <section data-setup="provider" data-ok={state.ok ? '' : undefined} className="mb-8">
      <h2 className="text-sm font-medium text-text-primary">A provider is configured</h2>
      {state.ok ? (
        <p className="mt-1 text-console-12 text-text-secondary">
          Default provider: <span className="font-mono">{state.provider}</span>
        </p>
      ) : (
        <p className="mt-1 text-console-12 text-error">
          {state.provider === null
            ? 'No default provider is set. A stage that names no provider is refused when it starts.'
            : `The default provider ${state.provider} is not registered on this install.`}{' '}
          <Link className="underline" to="/console/settings">
            Set one in Settings
          </Link>
          .
        </p>
      )}
      <p className="mt-1 text-console-11 text-text-tertiary">
        Registered: {state.registered.length === 0 ? 'none' : state.registered.join(', ')}
      </p>
    </section>
  );
}

/**
 * When the wake watcher last read, what it reported failing, when it could not record its
 * passes, and the last time a watcher process died, in the record's own facts. A record
 * that exists but does not read (`lastPassUnreadable`) says so, not "never".
 */
export function watcherLine(
  observing: Pick<Observing, 'lastPass' | 'lastPassUnreadable'>,
  now = Date.now()
): string {
  const { lastPass, lastPassUnreadable } = observing;
  if (lastPassUnreadable !== null)
    return `The wake watcher's last-pass record could not be read: ${lastPassUnreadable}`;
  if (lastPass === null) return 'The wake watcher has never recorded a pass on this install.';
  const { lastExit, lastRecordFailure: gap } = lastPass;
  const unrecorded =
    gap === undefined
      ? ''
      : ` It could not record its passes from ${relativeTime(gap.since, now)} to ${relativeTime(gap.at, now)} in ${gap.path}: ${gap.error}.`;
  const exit =
    lastExit === undefined
      ? ''
      : ` A watcher (pid ${String(lastExit.pid)}) exited with code ${String(lastExit.code)} ${relativeTime(lastExit.at, now)}: ${lastExit.reason}`;
  return `${passLine(lastPass, now)}${unrecorded}${exit}`;
}

function passLine(lastPass: NonNullable<Observing['lastPass']>, now: number): string {
  const read = `The wake watcher last read ${relativeTime(lastPass.at, now)}`;
  const failed = Object.values(lastPass.parts).flatMap(part =>
    part === undefined || part.ok ? [] : part.errors
  );
  if (!lastPass.ok) return `${read}, and that pass failed: ${failed.join('; ')}.`;
  if (lastPass.lastFailure === undefined) return `${read}.`;
  return `${read}. It failed a pass ${relativeTime(lastPass.lastFailure.at, now)}: ${lastPass.lastFailure.errors.join('; ')}.`;
}

type EventBinding = EventList['projects'][number]['events'][number];

/** How an event binding's events arrive, in words: by a watcher's reads, a delivery, or neither. */
export function servedText(binding: EventBinding): string {
  if (!binding.described) return binding.reason ?? 'not described';
  const ways = [
    ...(binding.observed ? [`observed every ${String(binding.everySeconds)} s`] : []),
    ...(binding.delivered ? ['started by a delivery to archon serve'] : []),
  ];
  const served = `${ways.join(' and ') || 'nothing starts it'}${binding.reason === null ? '' : ` (${binding.reason})`}`;
  return binding.addressNote === null ? served : `${served}; ${binding.addressNote}`;
}

/** The label that starts a binding, and who may add it. */
export function labelText({ label, labellers }: EventBinding['labels'][number]): string {
  const by =
    labellers === null
      ? 'anyone'
      : labellers.join(', ') || 'nobody: its limits have no login in common';
  return `label ${label}, added by ${by}`;
}

function EventRow({ binding }: { binding: EventBinding }): ReactElement {
  const { bindingId, workflow, event, labels, lastRead, lastFailure, fault } = binding;
  return (
    <li data-event={bindingId}>
      <span className="font-mono text-text-primary">{bindingId}</span>
      {event === null ? '' : ` on ${event}`}
      {workflow === null ? '' : ` starts ${workflow}`}: {servedText(binding)}
      {binding.observed
        ? `, ${lastRead === null ? 'not read yet' : `last read ${relativeTime(lastRead, Date.now())}`}`
        : ''}
      {labels.map(entry => (
        <p key={entry.label} data-label={entry.label}>
          {labelText(entry)}
        </p>
      ))}
      {fault === null ? null : (
        <p data-fault className="text-error">
          {fault.reason}. Fix: {fault.fix}
        </p>
      )}
      {lastFailure === null ? null : (
        <p className="text-warning">
          Last failure {relativeTime(lastFailure.at, Date.now())}: {lastFailure.error}
        </p>
      )}
    </li>
  );
}

function EventBindings({ events }: { events: EventBinding[] }): ReactElement {
  return (
    <ul className="mt-1 flex flex-col gap-1">
      {events.map(binding => (
        <EventRow key={binding.file} binding={binding} />
      ))}
    </ul>
  );
}

/**
 * One project's event list: its bindings, those that may be its because nothing says which
 * project they serve, what else is wrong with the install's event files, and each fire-only
 * command. "None is registered" shows only when nothing at all hides one.
 */
export function EventRows({
  projects,
  faults,
  oldSources,
}: Pick<EventList, 'projects' | 'faults' | 'oldSources'>): ReactElement {
  const events = projects.flatMap(({ project, events }) => (project === null ? [] : events));
  const unplaced = projects.flatMap(({ project, events }) => (project === null ? events : []));
  const fires = projects.flatMap(project => project.fires);
  const shown = new Set([...events, ...unplaced].map(({ fault }) => fault?.reason));
  const reports = [...faults, ...oldSources].filter(({ reason }) => !shown.has(reason));
  return (
    <>
      <h3 className="font-semibold">Event bindings of this project</h3>
      {events.length > 0 ? (
        <EventBindings events={events} />
      ) : unplaced.length + reports.length > 0 ? (
        <p className="mt-1 text-text-tertiary">None that loads names this project.</p>
      ) : (
        <p className="mt-1 text-text-tertiary">
          None is registered. Add one with{' '}
          <span className="font-mono">archon event add &lt;file&gt;</span>.
        </p>
      )}
      {unplaced.length === 0 ? null : (
        <>
          <h3 className="mt-3 font-semibold text-warning">
            Project not known: these do not load or are not described
          </h3>
          <EventBindings events={unplaced} />
        </>
      )}
      {reports.length === 0 ? null : (
        <>
          <h3 className="mt-3 font-semibold text-warning">Event files that need you</h3>
          <ul className="mt-1 flex flex-col gap-1 text-error">
            {reports.map(({ reason, fix }) => (
              <li key={reason} data-event-report>
                {reason}. Fix: {fix}
              </li>
            ))}
          </ul>
        </>
      )}
      {fires.length === 0 ? null : (
        <>
          <h3 className="mt-3 font-semibold">Fire-only bindings</h3>
          <ul className="mt-1 flex flex-col gap-1">
            {fires.map(fire => (
              <li key={fire.file} data-fire={fire.bindingId}>
                {fire.workflow}: <span className="font-mono">{fire.command}</span>
              </li>
            ))}
          </ul>
        </>
      )}
    </>
  );
}

/** What this project's events start, and the last pass of the install's wake watcher. */
function EventsCheck({ projectId }: { projectId: string }): ReactElement {
  const { data: events, error } = useEntity<EventList>(K.events(projectId), () =>
    listEvents(projectId)
  );
  const { data: observing } = useEntity<Observing>(K.observing, getObserving);
  const failing =
    observing !== undefined &&
    (observing.lastPassUnreadable !== null ||
      (observing.lastPass !== null && !observing.lastPass.ok));
  return (
    <div data-observing className="mt-4 text-console-12 text-text-secondary">
      {error === undefined ? null : <p className="text-error">{error.message}</p>}
      {events === undefined ? null : <EventRows {...events} />}
      {observing === undefined ? null : (
        <p data-watcher className={`mt-2 ${failing ? 'text-error' : ''}`}>
          {watcherLine(observing)}
        </p>
      )}
      <p className="mt-1 text-console-11 text-text-tertiary">
        Whether every watcher runs this set: <span className="font-mono">archon trigger check</span>
        .
      </p>
    </div>
  );
}

type ResourceSlot = CapacityListResult['resources'][number];

const LIMIT_SOURCE: Record<ResourceSlot['source'], string> = {
  install_config: 'install config',
  start: 'from its starts (what they declare, or the default)',
};

/**
 * What a set did, in words: the number it saved, each start its drain refused and what starts it
 * again, each it put back to be prepared again, each drain that failed and how to retry it, and
 * the set's `undrainedHosts`, whose queued starts wait for that host's own drain.
 */
export function capacitySetLines(result: CapacitySetResult): string[] {
  const lines: string[] = [];
  // The field here always sets a number of runs; another caller's set may not.
  if (result.limit !== null)
    lines.push(
      `Saved: ${result.resource} runs ${String(result.limit)} at once${result.previous === null ? '' : ` (was ${String(result.previous)})`}.`
    );
  for (const start of result.refusedStarts) lines.push(`Refused: ${start.lines.join('; ')}`);
  for (const start of result.retryingStarts)
    lines.push(`Not started yet: ${start.lines.join('. ')}`);
  // The error comes last: it may end in its own period.
  for (const failure of result.failures) {
    if (failure.notRun) {
      lines.push(`The drain could not run, so no waiting start was drained: ${failure.error}`);
      continue;
    }
    lines.push(
      failure.hostId === undefined
        ? `A trigger file did not read, so its host was not drained: ${failure.error}`
        : `Draining host ${failure.hostId} failed. Its next pass tries again; archon trigger drain --host ${failure.hostId} retries now. The cause: ${failure.error}`
    );
  }
  if (result.undrainedHosts.length > 0)
    lines.push(
      `Starts queued for host(s) ${result.undrainedHosts.join(', ')} wait for that host's own drain.`
    );
  return lines;
}

/**
 * Set a resource's limit in the install config, through the same operation as `archon
 * capacity set`; the server drains its host, and `onSet` reads the capacity again. What the
 * set did, or why it was refused, shows beside the field.
 *
 * Only what the operator typed is state: until they type, the field shows `limit` as it is
 * now, so a read that lands after mount shows the limit in force, and a later read never
 * replaces what they typed. Set is off while the field equals the limit in force, so a click
 * without an edit writes nothing.
 */
export function CapacitySetter({
  resource,
  limit,
  onSet,
}: {
  resource: string;
  limit: number;
  onSet: () => void;
}): ReactElement {
  const [typed, setTyped] = useState<string | null>(null);
  const value = typed ?? String(limit);
  const [busy, setBusy] = useState(false);
  const [said, setSaid] = useState<{ lines: string[]; refused: boolean } | null>(null);
  const submit = async (): Promise<void> => {
    setBusy(true);
    setSaid(null);
    try {
      setSaid({
        lines: capacitySetLines(await setCapacity(resource, Number(value))),
        refused: false,
      });
      onSet();
    } catch (error) {
      setSaid({ lines: [error instanceof Error ? error.message : String(error)], refused: true });
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="mt-1 flex flex-col gap-1">
      <span className="inline-flex items-center gap-1">
        <input
          aria-label={`Runs at once on ${resource}`}
          className="w-14 rounded border border-border bg-transparent px-1 text-console-12"
          type="number"
          min={1}
          step={1}
          value={value}
          onChange={event => {
            setTyped(event.target.value);
          }}
        />
        <button
          type="button"
          className="rounded border border-border px-2 text-console-12"
          disabled={busy || Number(value) === limit}
          onClick={() => void submit()}
        >
          Set
        </button>
      </span>
      {said === null
        ? null
        : said.lines.map(line => (
            <span key={line} data-set-said className={said.refused ? 'text-error' : undefined}>
              {line}
            </span>
          ))}
    </div>
  );
}

/**
 * One resource: how many runs hold it of its limit, how many paused runs wait to continue and how
 * many starts are queued, then each of them in the order they go, and the setter.
 */
function CapacityRow({
  resource,
  label,
  slot,
  declared,
}: {
  resource: string;
  label: string;
  /** The resource as `capacity list` reads it; absent for one no start has used and no number names. */
  slot: ResourceSlot | undefined;
  declared: number | null;
}): ReactElement {
  const limit = slot?.limit ?? declared ?? 1;
  return (
    <li data-resource={resource}>
      <span className="font-mono text-text-primary">{label}</span>:{' '}
      <span data-held>{slot?.holders.length ?? 0}</span> of <span data-limit>{limit}</span> running
      {slot === undefined ? '' : ` (${LIMIT_SOURCE[slot.source]})`}
      {slot !== undefined && declared !== null && slot.limit !== declared
        ? ` (the binding declares ${String(declared)})`
        : ''}
      {slot === undefined || slot.waiters.length === 0 ? null : (
        <>
          , <span data-waiters>{slot.waiters.length}</span> waiting to continue
        </>
      )}
      , <span data-queued>{slot?.queued.length ?? 0}</span> queued
      {slot === undefined ||
      slot.holders.length + slot.waiters.length + slot.queued.length === 0 ? null : (
        <ul className="ml-4 text-console-11 text-text-tertiary">
          {slot.holders.map(holder => (
            <li key={holder.runId} data-holder={holder.runId}>
              holds: {holder.workflowName ?? 'a run'}{' '}
              <span className="font-mono">{holder.runId}</span>
            </li>
          ))}
          {slot.waiters.map(waiter => (
            <li key={waiter.runId} data-waiter={waiter.runId}>
              waits to continue: {waiter.workflowName ?? 'a run'}{' '}
              <span className="font-mono">{waiter.runId}</span>
            </li>
          ))}
          {slot.queued.map(start => (
            <li key={start.requestId} data-waiting={start.requestId}>
              waits: {start.workflowName ?? 'a start'} for host{' '}
              <span className="font-mono">{start.hostId}</span>
            </li>
          ))}
        </ul>
      )}
      <CapacitySetter
        resource={resource}
        limit={limit}
        onSet={() => {
          invalidate(K.capacity);
        }}
      />
    </li>
  );
}

/**
 * How much runs at once: the pack's resources, then every other resource on the install, each
 * as `capacity list` reads it (`GET /api/capacity/list`), the one read of a resource's limit,
 * holders, waiting paused runs and queue.
 */
export function CapacitySection({
  pack,
  heading,
}: {
  pack: PackGraph['capacity'];
  heading: string;
}): ReactElement | null {
  const { data, error } = useEntity<CapacityListResult>(K.capacity, listCapacity);
  const listed = data?.resources ?? [];
  const named = new Set(pack.map(entry => entry.resource));
  const others = listed.filter(slot => !named.has(slot.resource));
  if (pack.length === 0 && others.length === 0 && error === undefined) return null;
  return (
    <section data-setup="capacity" className="mb-8">
      <h2 className={heading}>How much runs at once</h2>
      {error === undefined ? null : <p className="text-console-12 text-error">{error.message}</p>}
      <ul className="mt-2 flex flex-col gap-2 text-console-12 text-text-secondary">
        {pack.map(entry => (
          <CapacityRow
            key={entry.resource}
            resource={entry.resource}
            label={entry.stages.join(' · ')}
            slot={listed.find(slot => slot.resource === entry.resource)}
            declared={entry.declared}
          />
        ))}
      </ul>
      {others.length === 0 ? null : (
        <>
          <h3 className="mt-3 text-console-12 text-text-primary">
            Other resources on this install
          </h3>
          <ul className="mt-2 flex flex-col gap-2 text-console-12 text-text-secondary">
            {others.map(slot => (
              <CapacityRow
                key={slot.resource}
                resource={slot.resource}
                label={slot.resource}
                slot={slot}
                declared={null}
              />
            ))}
          </ul>
        </>
      )}
    </section>
  );
}

/** Which model each role of a stage runs on for the rules that start it, and what set it. */
export function RolesSection({
  graph,
  heading,
}: {
  graph: Pick<PackGraph, 'pack' | 'stages' | 'rules' | 'timerRulesRead' | 'entries'>;
  heading: string;
}): ReactElement | null {
  const stages = stageModels(graph);
  if (stages.length === 0) return null;
  const timersMissing =
    !graph.timerRulesRead && graph.entries.some(entry => entry.kind === 'timer');
  return (
    <section data-setup="roles" className="mb-8">
      <h2 className={heading}>Which model each role runs on</h2>
      <p className="mt-1 text-console-12 text-text-tertiary">
        For a new start by a registered rule. An item that already has a run config keeps its own.
      </p>
      <p className="mt-1 text-console-12 text-text-tertiary">
        A rule whose file does not read is not shown here:{' '}
        <span className="font-mono">archon trigger check</span> lists such files with their fix.
      </p>
      {timersMissing ? (
        <p data-timer-rules className="mt-1 text-console-12 text-text-tertiary">
          Rules that a timer fires may be missing here:{' '}
          <span className="font-mono">archon pack graph {graph.pack}</span> shows them too.
        </p>
      ) : null}
      <ul className="mt-2 flex flex-col gap-2 text-console-12 text-text-secondary">
        {stages.map(({ stage, answers, unstarted }) => (
          <li key={stage} data-roles={stage}>
            <span className="font-mono text-text-primary">{stage}</span>
            {unstarted === null ? null : `: no rule shown here starts it. It names ${unstarted}`}
            <ul className="ml-4">
              {answers.map(({ text, problem, rules }) => (
                <li key={text} className={problem ? 'text-error' : undefined}>
                  {text}
                  {rules.length === 0 ? '' : ` (rule ${rules.join(', ')})`}
                </li>
              ))}
            </ul>
          </li>
        ))}
      </ul>
    </section>
  );
}

export function PackSetup({
  graph,
  projectId,
}: {
  graph: PackGraph;
  projectId: string;
}): ReactElement {
  const state = bindingState(graph);
  const heading = 'text-sm font-medium text-text-primary';
  return (
    <>
      <section data-setup="bindings" className="mb-8">
        <h2 className={heading}>Bindings between stages</h2>
        <p data-binding-counts className="mt-1 text-console-12 text-text-secondary">
          {state.registered} of {state.declared} declared are registered on this install
          {state.leftOver.length === 0 ? '' : `, ${String(state.leftOver.length)} left over`}
        </p>
        {state.missing.length > 0 ? (
          <h3 className="mt-3 text-console-12 font-semibold text-warning">
            Declared, not registered: these start nothing
          </h3>
        ) : null}
        <ArrowList kind="missing" arrows={state.missing} />
        {state.leftOver.length > 0 ? (
          <h3 className="mt-3 text-console-12 font-semibold text-warning">
            Registered, not declared by the pack
          </h3>
        ) : null}
        <ArrowList kind="left-over" arrows={state.leftOver} />
        {state.problems.length > 0 ? (
          <ul
            data-arrows="problems"
            className="mt-3 flex flex-col gap-1 text-console-12 text-error"
          >
            {state.problems.map(({ arrow, problem }) => (
              <li key={`${arrowText(arrow)}|${problem}`}>
                <span className="font-mono">{arrowText(arrow)}</span>: {problem}
              </li>
            ))}
          </ul>
        ) : null}
      </section>
      <section data-setup="entries" className="mb-8">
        <h2 className={heading}>How work gets in</h2>
        {graph.entries.length === 0 ? (
          <p className="mt-1 text-console-12 text-text-tertiary">
            The pack declares no timer, clock, event or fire binding: a stage is started by hand.
          </p>
        ) : (
          <ul className="mt-2 flex flex-col gap-1 text-console-12 text-text-secondary">
            {graph.entries.map(entry => (
              <li key={entry.binding} data-entry={entry.binding}>
                <span className="font-mono text-text-primary">{entry.binding}</span>:{' '}
                {entry.kind === 'event' ? 'an' : 'a'} {entry.kind} binding that starts{' '}
                <span className="font-mono">{entry.stage}</span>
              </li>
            ))}
          </ul>
        )}
        <EventsCheck projectId={projectId} />
      </section>
      <RolesSection graph={graph} heading={heading} />
      <CapacitySection pack={graph.capacity} heading={heading} />
      {graph.discoveryErrors.length > 0 ? (
        <section data-setup="errors" className="mb-8">
          <h2 className={heading}>Workflows that did not load</h2>
          <ul className="mt-2 flex flex-col gap-1 text-console-12 text-error">
            {graph.discoveryErrors.map(failure => (
              <li key={`${failure.filename}|${failure.error}`}>
                <span className="font-mono">{failure.filename}</span>: {failure.error}
              </li>
            ))}
          </ul>
        </section>
      ) : null}
    </>
  );
}

export function PackSetupPage(): ReactElement {
  const { projectId = '', pack = '' } = useParams<{ projectId: string; pack: string }>();
  const { data: graph, error } = useEntity<PackGraph>(K.packGraph(projectId, pack), () =>
    getPackGraph(projectId, pack)
  );
  return (
    <section className="flex h-full min-h-0 flex-col">
      <header className="border-b border-border px-4 py-4 md:px-6">
        <h1 className="truncate text-base font-medium text-text-primary">{pack}: setup</h1>
        <p className="text-xs text-text-tertiary">
          <Link className="underline" to={projectPath(projectId, 'board')}>
            Back to the board
          </Link>
        </p>
      </header>
      <div className="min-h-0 flex-1 overflow-y-auto px-4 pb-8 pt-4 md:px-6">
        {error !== undefined ? <p className="text-console-12 text-error">{error.message}</p> : null}
        {graph === undefined && error === undefined ? (
          <p className="text-console-12 text-text-tertiary">Reading the pack…</p>
        ) : null}
        <ProviderCheck />
        {graph === undefined ? null : <PackSetup graph={graph} projectId={projectId} />}
      </div>
    </section>
  );
}
