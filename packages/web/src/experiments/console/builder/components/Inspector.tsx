/**
 * Node inspector: edits the selected node's id, base fields, `when:`
 * condition, and variant-specific data. Every edit flows up through
 * `onPatch`/`onRename` into `BuilderPage`'s reducer — the inspector holds no
 * state of its own (id renames are committed on blur/Enter via a keyed
 * uncontrolled input so half-typed ids don't thrash the graph).
 */
import { useEffect, useRef, useState, type KeyboardEvent, type ReactElement } from 'react';
import { EDGE_ID_SEPARATOR } from '../flow/to-flow';
import { nodeCapabilities, nodeLabel } from '../variants';
import type { BaseFields, BuilderNode } from '../types';
import {
  CheckboxField,
  Field,
  SelectField,
  TextField,
  modelRefLabel,
  unlessBlank,
} from './inspector/fields';
import { PromptFields } from './inspector/PromptFields';
import { CommandFields } from './inspector/CommandFields';
import { BashFields } from './inspector/BashFields';
import { ScriptFields } from './inspector/ScriptFields';
import { LoopFields } from './inspector/LoopFields';
import { ApprovalFields } from './inspector/ApprovalFields';
import { CancelFields } from './inspector/CancelFields';
import { WaitFields } from './inspector/WaitFields';

interface InspectorProps {
  node: BuilderNode | null;
  /** How many nodes are selected (the inspector shows a hint for 0 / >1). */
  selectionCount: number;
  /** Ids the `when:` builder may reference (every other node). */
  otherIds: readonly string[];
  onPatch: (node: BuilderNode) => void;
  onRename: (id: string, nextId: string) => void;
}

type TriggerRule = NonNullable<BaseFields['trigger_rule']>;

// Keyed by the generated wire type, so a rule added to or removed from the engine's
// schema fails type-check here. Key order is the select's display order.
const TRIGGER_RULE_OPTIONS: Record<TriggerRule, true> = {
  all_success: true,
  one_success: true,
  none_failed_min_one_success: true,
  all_done: true,
};
const TRIGGER_RULES = Object.keys(TRIGGER_RULE_OPTIONS) as TriggerRule[];

function VariantFields({
  node,
  onPatch,
}: {
  node: BuilderNode;
  onPatch: (node: BuilderNode) => void;
}): ReactElement {
  switch (node.variant) {
    case 'prompt':
      return (
        <PromptFields
          data={node.data}
          onChange={(data): void => {
            onPatch({ ...node, data });
          }}
        />
      );
    case 'command':
      return (
        <CommandFields
          data={node.data}
          onChange={(data): void => {
            onPatch({ ...node, data });
          }}
        />
      );
    case 'bash':
      return (
        <BashFields
          data={node.data}
          onChange={(data): void => {
            onPatch({ ...node, data });
          }}
        />
      );
    case 'script':
      return (
        <ScriptFields
          data={node.data}
          onChange={(data): void => {
            onPatch({ ...node, data });
          }}
        />
      );
    case 'loop':
      return (
        <LoopFields
          data={node.data}
          onChange={(data): void => {
            onPatch({ ...node, data });
          }}
        />
      );
    case 'approval':
      return (
        <ApprovalFields
          data={node.data}
          onChange={(data): void => {
            onPatch({ ...node, data });
          }}
        />
      );
    case 'wait':
      return (
        <WaitFields
          data={node.data}
          onChange={(data): void => {
            onPatch({ ...node, data });
          }}
        />
      );
    case 'cancel':
      return (
        <CancelFields
          data={node.data}
          onChange={(data): void => {
            onPatch({ ...node, data });
          }}
        />
      );
    case 'opaque':
      return (
        <Field label="Read-only — saved unchanged">
          <pre className="max-h-80 overflow-auto rounded-md border border-border bg-surface-inset p-2 font-mono text-console-11 text-text-secondary">
            {JSON.stringify(node.data.fields, null, 2)}
          </pre>
        </Field>
      );
  }
}

/** The node's `when:` condition as plain text; the server validates it. */
export function WhenField({
  when,
  onChange,
}: {
  when: string | undefined;
  onChange: (when: string | undefined) => void;
}): ReactElement {
  return (
    <TextField
      label="When (condition)"
      value={when ?? ''}
      placeholder="$node.output == 'value' && …"
      mono
      onChange={(next): void => {
        onChange(unlessBlank(next));
      }}
    />
  );
}

/**
 * What committing the typed id does: rename to `to`, show `error`, or nothing
 * (empty or unchanged). The builder checks only what it owns: its edge-id
 * separator, and collisions, which the reducer would otherwise reject silently,
 * leaving the typed id in the input while the graph keeps the old one. Every
 * other id rule is the engine's, reported by server validation.
 */
function planNodeRename(
  typed: string,
  id: string,
  otherIds: readonly string[]
): { to?: string; error?: string } {
  const next = typed.trim();
  if (next.length === 0 || next === id) return {};
  if (next.includes(EDGE_ID_SEPARATOR))
    return { error: `Ids cannot contain '${EDGE_ID_SEPARATOR}'.` };
  if (otherIds.includes(next)) return { error: `Another node already uses the id '${next}'.` };
  return { to: next };
}

export function Inspector({
  node,
  selectionCount,
  otherIds,
  onPatch,
  onRename,
}: InspectorProps): ReactElement {
  const idRef = useRef<HTMLInputElement | null>(null);
  const [renameError, setRenameError] = useState<string | null>(null);

  // A stale error must not follow the selection to a different node.
  const nodeId = node?.id;
  useEffect(() => {
    setRenameError(null);
  }, [nodeId]);

  if (node === null) {
    return (
      <div className="flex h-full items-center justify-center p-6 text-center text-console-13 text-text-tertiary">
        {selectionCount > 1
          ? `${String(selectionCount)} nodes selected — align, distribute, or copy them from the toolbar.`
          : 'Select a node to edit it.'}
      </div>
    );
  }

  const label = nodeLabel(node);
  const capabilities = nodeCapabilities(node);
  const patchBase = (patch: Partial<BaseFields>): void => {
    onPatch({ ...node, base: { ...node.base, ...patch } });
  };

  const commitRename = (): void => {
    const plan = planNodeRename(idRef.current?.value ?? '', node.id, otherIds);
    setRenameError(plan.error ?? null);
    if (plan.to !== undefined) onRename(node.id, plan.to);
  };

  return (
    <div className="flex h-full flex-col gap-3 overflow-y-auto p-3">
      <div className="flex items-center gap-2">
        <span
          aria-hidden
          className="h-5 w-0.75 shrink-0 rounded-sm"
          style={{ background: `var(--node-${node.variant})` }}
        />
        <span className="text-console-13 font-semibold text-text-primary">{label}</span>
        {capabilities.pausesRun === true ? (
          <span className="rounded-full border border-border px-1.5 py-px font-mono text-console-9 uppercase tracking-widest text-text-tertiary">
            pauses
          </span>
        ) : null}
      </div>

      <Field label="Node id">
        <input
          key={node.id}
          ref={idRef}
          type="text"
          defaultValue={node.id}
          spellCheck={false}
          onBlur={commitRename}
          onKeyDown={(e: KeyboardEvent<HTMLInputElement>): void => {
            if (e.key === 'Enter') commitRename();
          }}
          className="w-full rounded-md border border-border bg-surface px-2 py-1.5 font-mono text-console-13 text-text-primary outline-none focus:border-accent-bright/60"
        />
        {renameError !== null ? <p className="text-console-11 text-error">{renameError}</p> : null}
      </Field>

      <VariantFields node={node} onPatch={onPatch} />

      <hr className="border-border" />

      <Field label="Depends on (edit via canvas edges)">
        <div className="flex min-h-6.5 flex-wrap gap-1">
          {(node.base.depends_on ?? []).length === 0 ? (
            <span className="text-console-12 text-text-tertiary">no dependencies</span>
          ) : (
            (node.base.depends_on ?? []).map(dep => (
              <span
                key={dep}
                className="rounded bg-surface-inset px-1.5 py-0.5 font-mono text-console-11 text-text-secondary"
              >
                {dep}
              </span>
            ))
          )}
        </div>
      </Field>

      <WhenField
        when={node.base.when}
        onChange={(when): void => {
          patchBase({ when });
        }}
      />

      {node.variant !== 'opaque' ? (
        <SelectField
          label="Trigger rule"
          value={node.base.trigger_rule ?? 'all_success'}
          options={TRIGGER_RULES.map(rule => ({ value: rule, label: rule }))}
          onChange={(raw): void => {
            const rule = TRIGGER_RULES.find(r => r === raw);
            patchBase({ trigger_rule: rule === 'all_success' ? undefined : rule });
          }}
        />
      ) : null}

      {capabilities.honorsAiFields ? (
        <>
          <TextField
            label="Provider"
            value={node.base.provider ?? ''}
            mono
            placeholder="inherit"
            onChange={(raw): void => {
              patchBase({ provider: raw.length > 0 ? raw : undefined });
            }}
          />
          <ModelField
            model={node.base.model}
            onChange={(model): void => {
              patchBase({ model });
            }}
          />
          <CheckboxField
            label="Persist session across runs"
            checked={node.base.persist_session ?? false}
            onChange={(checked): void => {
              patchBase({ persist_session: checked ? true : undefined });
            }}
          />
        </>
      ) : null}

      {node.variant !== 'opaque' ? (
        <TextField
          label="Output type"
          value={node.base.output_type ?? ''}
          mono
          placeholder="e.g. plan, report"
          onChange={(raw): void => {
            patchBase({ output_type: raw.length > 0 ? raw : undefined });
          }}
        />
      ) : null}
    </div>
  );
}

/** A preference list is edited in the YAML; the inspector shows its order. */
function ModelField({
  model,
  onChange,
}: {
  model: BaseFields['model'];
  onChange: (next: string | undefined) => void;
}): ReactElement {
  if (Array.isArray(model)) {
    return (
      <Field label="Model">
        <span className="font-mono text-console-13 text-text-secondary">
          {modelRefLabel(model)}
        </span>
      </Field>
    );
  }
  return (
    <TextField
      label="Model"
      value={model ?? ''}
      mono
      placeholder="inherit (tier / @alias / literal)"
      onChange={(raw): void => {
        onChange(raw.length > 0 ? raw : undefined);
      }}
    />
  );
}
