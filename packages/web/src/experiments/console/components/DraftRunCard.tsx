import {
  useEffect,
  useRef,
  useState,
  type ClipboardEvent as ReactClipboardEvent,
  type DragEvent as ReactDragEvent,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactElement,
} from 'react';
import { Link, useSearchParams } from 'react-router';
import { WorkflowPicker } from './WorkflowPicker';
import { useEntity, invalidate } from '../store/cache';
import { K } from '../store/keys';
import * as skill from '../skills';
import { startFailure } from '../lib/start-refusal';
import { orderWithRecommended } from '../lib/recommended';
import { collectSuppliedInputs } from '../lib/workflow-inputs';
import { takeRerun } from '../lib/rerun';
import { shortRunId } from '../lib/format';
import { runDetailPath } from '../primitives/run';
import { collectRunModelOverrides, type RunModelOverrideRow } from '../lib/run-model-overrides';

interface DraftRunCardProps {
  projectId: string;
  projectCwd: string;
}

type Mode = 'collapsed' | 'expanded';

const LAST_WORKFLOW_KEY = 'archon.console.lastWorkflow';

interface InputDraft {
  workflow: string;
  values: Readonly<Record<string, string>>;
}

const NO_INPUTS: InputDraft = { workflow: '', values: {} };

const MAX_FILES = 5;
const MAX_FILE_BYTES = 10 * 1024 * 1024;
/** Client-side accept hint; the server is the security boundary. */
const ACCEPT_HINT =
  'text/*,image/*,application/pdf,.md,.json,.yaml,.yml,.toml,.ts,.tsx,.js,.jsx,.py,.go,.rs,.sh,.sql,.html,.css';

function formatBytes(n: number): string {
  if (n < 1024) return `${n.toString()} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / 1024 / 1024).toFixed(1)} MB`;
}

function readLastWorkflow(): string {
  try {
    return localStorage.getItem(LAST_WORKFLOW_KEY) ?? '';
  } catch {
    return '';
  }
}

function writeLastWorkflow(name: string): void {
  try {
    localStorage.setItem(LAST_WORKFLOW_KEY, name);
  } catch {
    /* ignore */
  }
}

/**
 * DraftRunCard — the "start a run" primitive, rendered as a card that lives
 * at the top of the Active list.
 *
 * Two modes:
 *   collapsed   thin `+ Start a new run` row
 *   expanded    full card with workflow picker + context textarea + Start
 *
 * Mental model: same shape as a paused-approval card. One is "the agent is
 * waiting for you," the other is "you are about to kick off the agent." Both
 * surface the same input primitive in the same place.
 *
 * Keybind: `N` anywhere (except while typing in another input) opens the
 * expanded state and focuses the textarea. Enter starts; Esc collapses.
 */
function resolveDraftWorkflowName(
  current: string,
  sortedWorkflows: readonly { name: string }[],
  adoptRunId: string | null
): string {
  const pick = sortedWorkflows[0];
  if (pick === undefined) return current;
  if (current.length > 0 && sortedWorkflows.some(w => w.name === current)) return current;
  if (adoptRunId !== null && current.length > 0) return current;
  return pick.name;
}

function draftPromptPlaceholder(adoptRunId: string | null, workflowName: string): string {
  if (workflowName.length === 0) return 'Pick a workflow to start…';
  return adoptRunId !== null
    ? `enter your decision note to continue \`${workflowName}\`…`
    : `what should \`${workflowName}\` work on?`;
}

export function DraftRunCard({ projectId, projectCwd }: DraftRunCardProps): ReactElement {
  const inputRef = useRef<HTMLTextAreaElement | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  // One-shot flag set by the global `n` keybind. When true, expanding the
  // card auto-opens the workflow picker (so the user can filter + pick
  // before touching the context box).
  const summonedRef = useRef(false);
  const [searchParams, setSearchParams] = useSearchParams();
  const [mode, setMode] = useState<Mode>('collapsed');
  const [draftTarget, setDraftTarget] = useState<{ workflow: string; adoptRunId: string | null }>(
    () => ({
      workflow: readLastWorkflow(),
      adoptRunId: null,
    })
  );
  const { workflow: workflowName, adoptRunId } = draftTarget;
  const [context, setContext] = useState('');
  const [files, setFiles] = useState<File[]>([]);
  const [dragOver, setDragOver] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  /** The run the last launch started, linked under the collapsed card. */
  const [startedRun, setStartedRun] = useState<{ id: string; workflow: string } | null>(null);
  // Values for a workflow's declared `inputs:` (#2554), keyed by input name, held with
  // the workflow they were filled for, so one workflow's values can never be shown or
  // submitted against another's declaration, whichever path changes the workflow.
  const [inputDraft, setInputDraft] = useState<InputDraft>(NO_INPUTS);
  const inputValues = inputDraft.workflow === workflowName ? inputDraft.values : {};
  // The required inputs the engine's last refusal named (`missing_inputs`), for the workflow
  // it judged, so the card marks those fields. The card checks nothing itself.
  const [missing, setMissing] = useState<{ workflow: string; names: readonly string[] }>({
    workflow: '',
    names: [],
  });
  const missingNames = missing.workflow === workflowName ? missing.names : [];

  // Picking another workflow discards what was filled for the previous one; confirming
  // the selected one keeps it. A handler, not an effect on `workflowName`: that would
  // also run after a re-run sets the workflow and its inputs together, and wipe them.
  const pickWorkflow = (name: string): void => {
    if (name === workflowName) return;
    setDraftTarget({ workflow: name, adoptRunId: null });
    setInputDraft(NO_INPUTS);
  };
  const [modelOverrideRows, setModelOverrideRows] = useState<RunModelOverrideRow[]>([]);
  const nextModelOverrideId = useRef(1);

  // Pre-fill from the start-run link (`lib/rerun.ts`). Reacts to searchParams so the card
  // expands whether you arrive by navigation (same project, params change only) or by a
  // fresh mount. Strips the params on entry so reload doesn't re-trigger.
  useEffect(() => {
    const taken = takeRerun(searchParams);
    if (taken === null) return;
    const { rerun, rest } = taken;
    // A link replaces the whole draft. A start-run link keeps the card's workflow pick.
    setDraftTarget(current => ({
      workflow: rerun.workflow ?? current.workflow,
      adoptRunId: rerun.adoptRunId ?? null,
    }));
    setInputDraft(
      rerun.workflow === null ? NO_INPUTS : { workflow: rerun.workflow, values: rerun.inputs }
    );
    setContext(rerun.message ?? '');
    setFiles([]);
    setModelOverrideRows([]);
    setError(null);
    setMode('expanded');
    setSearchParams(rest, { replace: true });
  }, [searchParams, setSearchParams]);

  const addFiles = (incoming: File[]): void => {
    if (incoming.length === 0) return;
    const oversize = incoming.find(f => f.size > MAX_FILE_BYTES);
    if (oversize !== undefined) {
      setError(`"${oversize.name}" is larger than 10 MB.`);
      return;
    }
    setFiles(prev => {
      const merged = [...prev, ...incoming];
      if (merged.length > MAX_FILES) {
        setError(`Max ${MAX_FILES.toString()} files per run.`);
        return merged.slice(0, MAX_FILES);
      }
      setError(null);
      return merged;
    });
  };

  const removeFile = (idx: number): void => {
    setFiles(prev => prev.filter((_, i) => i !== idx));
  };

  const { data: workflowData, error: workflowsError } = useEntity(K.workflows(projectCwd), () =>
    skill.listWorkflows(projectCwd)
  );
  // Until the declarations load, the card cannot tell which filled inputs to send, and
  // sending none would drop a re-run's inputs, so it does not start.
  const workflowsLoaded = workflowData !== undefined;

  const allWorkflows = workflowData?.workflows ?? [];
  const recommendedNames = workflowData?.recommended ?? [];

  // Recommended workflows pinned on top in declared order, then the rest by
  // source/name. The picker draws a divider between the groups.
  const { ordered: sortedWorkflows } = orderWithRecommended(allWorkflows, recommendedNames);

  // Default workflow: last-used if still valid, else first available. When continuing a
  // prior run (`adoptRunId !== null`), preserve the pre-filled workflow name even if missing
  // so it does not silently fall back to an unrelated workflow.
  useEffect(() => {
    setDraftTarget(current => {
      const next = resolveDraftWorkflowName(current.workflow, sortedWorkflows, current.adoptRunId);
      return next === current.workflow ? current : { ...current, workflow: next };
    });
  }, [sortedWorkflows]);

  const unavailableContinuationWorkflow =
    adoptRunId !== null &&
    workflowsLoaded &&
    workflowName.length > 0 &&
    !sortedWorkflows.some(w => w.name === workflowName);

  // Declared inputs of the selected workflow (#2554). Empty for the overwhelming
  // majority of workflows, which declare none and render exactly as before.
  const declaredInputs = sortedWorkflows.find(w => w.name === workflowName)?.inputs ?? [];

  // Switching workflows discards the model bindings collected for the previous one.
  useEffect(() => {
    setModelOverrideRows([]);
  }, [workflowName]);

  // Global `N` keybind: expand + open the workflow picker so the user can
  // pick a workflow without first reaching for the mouse.
  useEffect(() => {
    const handler = (e: KeyboardEvent): void => {
      const target = e.target as HTMLElement | null;
      const typingElsewhere =
        target !== null &&
        (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.isContentEditable);
      if (typingElsewhere) return;
      if (e.key === 'n' && !e.metaKey && !e.ctrlKey && !e.altKey) {
        e.preventDefault();
        summonedRef.current = true;
        setMode('expanded');
      }
    };
    window.addEventListener('keydown', handler);
    return (): void => {
      window.removeEventListener('keydown', handler);
    };
  }, []);

  // After entering expanded mode, either open the workflow picker (when
  // summoned via `n`) or focus the textarea (every other path: click, rerun
  // query params). The summon-open is fire-and-forget — closing the picker
  // hands focus to the textarea via the WorkflowPicker.onClose callback.
  useEffect(() => {
    if (mode !== 'expanded') return;
    requestAnimationFrame(() => {
      if (summonedRef.current) {
        summonedRef.current = false;
        const trigger = document.querySelector<HTMLButtonElement>('[data-keymap-workflow-trigger]');
        if (trigger !== null && !trigger.disabled) {
          trigger.click();
          return;
        }
      }
      inputRef.current?.focus();
    });
  }, [mode]);

  const submit = async (): Promise<void> => {
    if (!workflowsLoaded) return;
    if (workflowName.length === 0) {
      setError('Pick a workflow first.');
      return;
    }
    if (unavailableContinuationWorkflow) {
      setError(
        `Workflow "${workflowName}" is not available in this project. Pick another workflow or clear the continuation.`
      );
      return;
    }
    setError(null);
    setMissing({ workflow: '', names: [] });
    setSubmitting(true);
    const suppliedInputs = collectSuppliedInputs(declaredInputs, inputValues);
    const collectedModelOverrides = collectRunModelOverrides(modelOverrideRows);
    if (!collectedModelOverrides.ok) {
      setError(collectedModelOverrides.error);
      setSubmitting(false);
      return;
    }
    try {
      writeLastWorkflow(workflowName);
      const runId = await skill.startRun({
        projectId,
        workflow: workflowName,
        message: context,
        files: files.length > 0 ? files : undefined,
        // startRun already treats an empty map as "nothing supplied".
        inputs: suppliedInputs,
        tiers: collectedModelOverrides.overrides.tiers,
        aliases: collectedModelOverrides.overrides.aliases,
        ...(adoptRunId !== null ? { adoptRunId } : {}),
      });
      // The run row exists once the route answers with its id; nudge the runs feed so its
      // card appears now rather than on the next poll tick.
      setStartedRun(runId === undefined ? null : { id: runId, workflow: workflowName });
      setContext('');
      setFiles([]);
      setInputDraft(NO_INPUTS);
      setDraftTarget(current => ({ ...current, adoptRunId: null }));
      setModelOverrideRows([]);
      setMode('collapsed');
      invalidate('runs');
    } catch (err: unknown) {
      const failure = startFailure(err);
      setMissing({ workflow: workflowName, names: failure.missing });
      setError(failure.message);
    } finally {
      setSubmitting(false);
    }
  };

  const collapse = (): void => {
    setMode('collapsed');
    setFiles([]);
    setInputDraft(NO_INPUTS);
    setDraftTarget(current => ({ ...current, adoptRunId: null }));
    setModelOverrideRows([]);
    setMissing({ workflow: '', names: [] });
    setError(null);
  };

  const onTextareaKey = (e: ReactKeyboardEvent<HTMLTextAreaElement>): void => {
    // Don't submit while an IME composition is in progress (Japanese,
    // Chinese, Korean, etc. — the first Enter accepts a candidate).
    if (e.nativeEvent.isComposing || e.keyCode === 229) return;
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      void submit();
      return;
    }
    if (e.key === 'Escape') {
      e.preventDefault();
      collapse();
    }
  };

  const onDragOver = (e: ReactDragEvent<HTMLDivElement>): void => {
    if (!e.dataTransfer.types.includes('Files')) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = 'copy';
    if (!dragOver) setDragOver(true);
  };

  const onDragLeave = (e: ReactDragEvent<HTMLDivElement>): void => {
    // Only un-flag when leaving the bounding rect, not on each child crossover.
    if (e.currentTarget.contains(e.relatedTarget as Node | null)) return;
    setDragOver(false);
  };

  const onDrop = (e: ReactDragEvent<HTMLDivElement>): void => {
    e.preventDefault();
    setDragOver(false);
    const dropped = Array.from(e.dataTransfer.files);
    if (dropped.length > 0) addFiles(dropped);
  };

  const onPaste = (e: ReactClipboardEvent<HTMLTextAreaElement>): void => {
    const items = Array.from(e.clipboardData.items);
    const pastedFiles: File[] = [];
    for (const item of items) {
      if (item.kind === 'file') {
        const f = item.getAsFile();
        if (f !== null) pastedFiles.push(f);
      }
    }
    if (pastedFiles.length > 0) {
      e.preventDefault();
      addFiles(pastedFiles);
    }
  };

  const renderDraftActions = (): ReactElement => (
    <>
      <div className="mt-2 flex items-center justify-between gap-2">
        <div className="flex items-center gap-3">
          <button
            type="button"
            onClick={() => {
              fileInputRef.current?.click();
            }}
            disabled={submitting || files.length >= MAX_FILES}
            className="flex items-center gap-1 rounded p-1 text-text-tertiary transition-colors hover:bg-surface-hover hover:text-text-primary disabled:opacity-40"
            title={
              files.length >= MAX_FILES
                ? `Max ${MAX_FILES.toString()} files attached`
                : 'Attach files · drop or paste also work'
            }
            aria-label="Attach files"
          >
            <span aria-hidden className="text-console-12">
              📎
            </span>
          </button>
          <span className="flex items-center gap-3.5 font-mono text-console-11 text-text-tertiary">
            <span>
              <span className="rounded border border-border px-1.5 py-px text-text-secondary">
                ↵
              </span>{' '}
              start
            </span>
            <span>
              <span className="rounded border border-border px-1.5 py-px text-text-secondary">
                ⇧↵
              </span>{' '}
              newline
            </span>
            <span>
              <span className="rounded border border-border px-1.5 py-px text-text-secondary">
                esc
              </span>{' '}
              cancel
            </span>
          </span>
        </div>
        <button
          type="button"
          onClick={() => void submit()}
          disabled={
            submitting ||
            !workflowsLoaded ||
            workflowName.length === 0 ||
            unavailableContinuationWorkflow
          }
          className="brand-bar flex items-center gap-1.5 rounded-lg px-3.75 py-2.25 text-console-13 font-bold text-white shadow-[0_6px_18px_-8px_color-mix(in_oklch,var(--brand-magenta),transparent_30%)] transition-all hover:-translate-y-px hover:brightness-110 active:brightness-95 disabled:translate-y-0 disabled:opacity-50 disabled:shadow-none"
        >
          {submitting ? 'Starting…' : 'Start run'}
          <span aria-hidden className="text-console-10 leading-none opacity-80">
            ▶
          </span>
        </button>
      </div>

      {unavailableContinuationWorkflow && error === null ? (
        <p className="mt-1 font-mono text-console-11 text-error">
          Workflow "{workflowName}" is not available in this project. Clear the continuation or pick
          an available workflow.
        </p>
      ) : null}
      {error !== null ? <p className="mt-1 font-mono text-console-11 text-error">{error}</p> : null}
      {workflowsError !== undefined && !workflowsLoaded ? (
        <p className="mt-1 font-mono text-console-11 text-error">
          Could not load workflows: {workflowsError.message}
        </p>
      ) : null}
    </>
  );

  if (mode === 'collapsed') {
    const card = (
      <button
        type="button"
        onClick={() => {
          setStartedRun(null);
          setMode('expanded');
        }}
        className="group flex w-full items-center gap-2.75 rounded-console-12 border border-dashed border-border bg-surface px-4.5 py-3.75 text-left transition-colors hover:border-accent-bright/50 hover:bg-surface-elevated"
        title="Start a new run — press N"
      >
        <span aria-hidden className="flex text-accent-bright">
          +
        </span>
        <span className="text-console-14 font-semibold text-text-secondary transition-colors group-hover:text-text-primary">
          Start a new run
        </span>
        <span
          aria-hidden
          className="ml-auto rounded border border-border px-1.5 py-0.5 font-mono text-console-11 tabular-nums text-text-secondary"
        >
          N
        </span>
      </button>
    );
    if (startedRun === null) return card;
    return (
      <div className="flex flex-col gap-1.5">
        {card}
        <p data-started-run className="px-1 text-console-12 text-text-secondary">
          Started {startedRun.workflow} ·{' '}
          <Link
            to={runDetailPath({ id: startedRun.id, projectId })}
            className="font-mono underline decoration-border-bright underline-offset-2 hover:text-text-primary"
          >
            {shortRunId(startedRun.id)}
          </Link>
        </p>
      </div>
    );
  }

  return (
    <article
      className="relative rounded-console-12 border bg-surface-elevated"
      style={{
        // Soft-magenta hairline border on all four sides; the brand-gradient
        // strip is painted as an absolute child so the card can keep
        // `overflow: visible` (the workflow picker's dropdown escapes these
        // bounds). Glow per design (.draft-card box-shadow).
        borderColor: 'color-mix(in oklch, var(--brand-magenta), transparent 60%)',
        boxShadow: '0 10px 36px -18px color-mix(in oklch, var(--brand-magenta), transparent 50%)',
      }}
      onDragOver={onDragOver}
      onDragLeave={onDragLeave}
      onDrop={onDrop}
    >
      <span
        aria-hidden
        className="brand-bar pointer-events-none absolute bottom-0 left-0 top-0 w-0.75 rounded-l-console-12"
      />
      {dragOver ? (
        <div
          aria-hidden
          className="brand-bar-soft pointer-events-none absolute inset-0 z-10 flex items-center justify-center rounded"
        >
          <span className="rounded border border-[color:var(--brand-magenta)] bg-surface px-3 py-1.5 font-mono text-console-11 text-[color:var(--brand-magenta)]">
            drop files to attach
          </span>
        </div>
      ) : null}
      <div className="pl-5 pr-4 py-3">
        {/* Header: status dot + DRAFT label + workflow picker + close */}
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
          <span aria-hidden className="h-2.5 w-2.5 shrink-0 rounded-full bg-accent-bright" />
          <span className="shrink-0 text-console-10 font-semibold uppercase tracking-console-label text-accent-bright">
            Draft
          </span>
          <span className="mx-1 h-3 w-px shrink-0 bg-border" aria-hidden />
          <WorkflowPicker
            workflows={sortedWorkflows}
            recommendedNames={recommendedNames}
            value={workflowName}
            onChange={pickWorkflow}
            disabled={submitting}
            onClose={() => {
              requestAnimationFrame(() => {
                inputRef.current?.focus();
              });
            }}
          />
          {adoptRunId !== null ? (
            <span className="inline-flex items-center gap-1.5 rounded-full border border-accent-bright/40 bg-accent-bright/10 px-2.5 py-0.5 font-mono text-console-11 text-accent-bright">
              <span>Continuing run {shortRunId(adoptRunId)}</span>
              <button
                type="button"
                onClick={() =>
                  setDraftTarget(current => ({
                    workflow: resolveDraftWorkflowName(current.workflow, sortedWorkflows, null),
                    adoptRunId: null,
                  }))
                }
                disabled={submitting}
                aria-label="Clear continuation run"
                className="rounded px-0.5 hover:bg-surface-hover disabled:opacity-50"
              >
                ✕
              </button>
            </span>
          ) : null}
          <button
            type="button"
            onClick={collapse}
            disabled={submitting}
            className="ml-auto rounded p-1 text-text-tertiary transition-colors hover:bg-surface-hover hover:text-text-primary disabled:opacity-50"
            aria-label="Cancel draft"
            title="Cancel (Esc)"
          >
            <span aria-hidden className="text-console-12">
              ✕
            </span>
          </button>
        </div>

        {/* Declared inputs (#2554) — only for workflows that declare a signature. The card
            shows the declaration and checks nothing itself: the run route answers with the
            engine's refusal, which is shown below, before any worktree, clone, or AI cost. */}
        {declaredInputs.length > 0 ? (
          <div className="mt-3 space-y-2.5 rounded-lg border border-border bg-surface-inset px-3 py-2.5">
            <p className="font-mono text-console-10 uppercase tracking-console-label text-text-tertiary">
              Inputs
            </p>
            {declaredInputs.map(declared => (
              <label key={declared.name} className="block">
                <span className="flex items-baseline gap-1.5 font-mono text-console-11 text-text-secondary">
                  {declared.name}
                  {declared.required ? (
                    <span className="text-[color:var(--brand-magenta)]" title="Required">
                      *
                    </span>
                  ) : null}
                </span>
                {declared.description !== null ? (
                  <span className="mt-0.5 block text-console-11 leading-snug text-text-tertiary">
                    {declared.description}
                  </span>
                ) : null}
                <input
                  type="text"
                  value={inputValues[declared.name] ?? ''}
                  onChange={e => {
                    const { value } = e.target;
                    setInputDraft({
                      workflow: workflowName,
                      values: { ...inputValues, [declared.name]: value },
                    });
                    setMissing(current => ({
                      ...current,
                      names: current.names.filter(name => name !== declared.name),
                    }));
                    if (error !== null) setError(null);
                  }}
                  placeholder={declared.default ?? (declared.required ? 'required' : 'optional')}
                  disabled={submitting}
                  aria-invalid={missingNames.includes(declared.name) || undefined}
                  className={`mt-1 w-full rounded-md border border-border ${missingNames.includes(declared.name) ? 'ring-1 ring-error' : ''} bg-surface px-2.5 py-1.5 font-mono text-console-12 text-text-primary placeholder:text-text-tertiary focus:border-accent-bright/50 focus:outline-none focus:ring-[3px] focus:ring-accent-bright/10 disabled:opacity-50`}
                />
                {missingNames.includes(declared.name) ? (
                  <span className="mt-0.5 block font-mono text-console-11 text-error">
                    Needed to start this run.
                  </span>
                ) : null}
              </label>
            ))}
          </div>
        ) : null}

        <div className="mt-3 rounded-lg border border-border bg-surface-inset px-3 py-2.5">
          <div className="flex items-center justify-between gap-3">
            <div>
              <p className="font-mono text-console-10 uppercase tracking-console-label text-text-tertiary">
                Model bindings
              </p>
              <p className="mt-0.5 text-console-11 text-text-tertiary">
                {modelOverrideRows.length === 0
                  ? 'As authored'
                  : 'Only the named tiers and aliases change for this run.'}
              </p>
            </div>
            <button
              type="button"
              onClick={() => {
                const id = nextModelOverrideId.current;
                nextModelOverrideId.current += 1;
                setModelOverrideRows(prev => [...prev, { id, name: '', spec: '' }]);
              }}
              disabled={submitting}
              className="shrink-0 rounded border border-border px-2.5 py-1 font-mono text-console-11 text-text-secondary transition-colors hover:border-border-bright hover:text-text-primary disabled:opacity-40"
            >
              + binding
            </button>
          </div>
          {modelOverrideRows.length > 0 ? (
            <div className="mt-2 space-y-2">
              {modelOverrideRows.map(row => (
                <div key={row.id} className="flex items-center gap-2">
                  <input
                    value={row.name}
                    onChange={e => {
                      const name = e.target.value;
                      setModelOverrideRows(prev =>
                        prev.map(candidate =>
                          candidate.id === row.id ? { ...candidate, name } : candidate
                        )
                      );
                      if (error !== null) setError(null);
                    }}
                    placeholder="large or @planner"
                    aria-label="Tier or alias"
                    disabled={submitting}
                    className="w-37.5 rounded-md border border-border bg-surface px-2.5 py-1.5 font-mono text-console-12 text-text-primary placeholder:text-text-tertiary focus:border-accent-bright/50 focus:outline-none disabled:opacity-50"
                  />
                  <span className="font-mono text-console-11 text-text-tertiary">=</span>
                  <input
                    value={row.spec}
                    onChange={e => {
                      const spec = e.target.value;
                      setModelOverrideRows(prev =>
                        prev.map(candidate =>
                          candidate.id === row.id ? { ...candidate, spec } : candidate
                        )
                      );
                      if (error !== null) setError(null);
                    }}
                    placeholder="openai/gpt-5.6"
                    aria-label="Model spec"
                    disabled={submitting}
                    className="min-w-0 flex-1 rounded-md border border-border bg-surface px-2.5 py-1.5 font-mono text-console-12 text-text-primary placeholder:text-text-tertiary focus:border-accent-bright/50 focus:outline-none disabled:opacity-50"
                  />
                  <button
                    type="button"
                    onClick={() => {
                      setModelOverrideRows(prev =>
                        prev.filter(candidate => candidate.id !== row.id)
                      );
                    }}
                    disabled={submitting}
                    className="rounded p-1 text-text-tertiary transition-colors hover:bg-error/10 hover:text-error disabled:opacity-40"
                    aria-label={`Remove model binding ${row.name || String(row.id)}`}
                  >
                    ✕
                  </button>
                </div>
              ))}
            </div>
          ) : null}
        </div>

        {/* Body: context textarea */}
        <div className="mt-3">
          <textarea
            ref={inputRef}
            value={context}
            onChange={e => {
              setContext(e.target.value);
              if (error !== null) setError(null);
            }}
            onKeyDown={onTextareaKey}
            onPaste={onPaste}
            placeholder={draftPromptPlaceholder(adoptRunId, workflowName)}
            rows={2}
            disabled={submitting}
            className="min-h-18.5 w-full resize-none rounded-lg border border-border bg-surface px-3.5 py-3.25 text-console-14 leading-normal text-text-primary placeholder:text-text-tertiary focus:border-accent-bright/50 focus:outline-none focus:ring-[3px] focus:ring-accent-bright/10 disabled:opacity-50"
          />

          {files.length > 0 ? (
            <ul className="mt-2 flex flex-wrap gap-1.5">
              {files.map((f, idx) => (
                <li
                  key={`${f.name}:${idx.toString()}`}
                  className="flex items-center gap-1.5 rounded border border-border bg-surface-inset px-2 py-1 font-mono text-console-11 text-text-secondary"
                >
                  <span aria-hidden>📎</span>
                  <span className="max-w-40 truncate">{f.name}</span>
                  <span className="text-text-tertiary">{formatBytes(f.size)}</span>
                  <button
                    type="button"
                    onClick={() => {
                      removeFile(idx);
                    }}
                    disabled={submitting}
                    className="ml-1 rounded p-0.5 text-text-tertiary transition-colors hover:bg-error/10 hover:text-error disabled:opacity-40"
                    aria-label={`Remove ${f.name}`}
                  >
                    ✕
                  </button>
                </li>
              ))}
            </ul>
          ) : null}

          <input
            ref={fileInputRef}
            type="file"
            multiple
            accept={ACCEPT_HINT}
            className="hidden"
            onChange={e => {
              const picked = e.target.files === null ? [] : Array.from(e.target.files);
              addFiles(picked);
              // Allow re-picking the same file: reset so onChange fires next time.
              e.target.value = '';
            }}
          />

          {renderDraftActions()}
        </div>
      </div>
    </article>
  );
}
