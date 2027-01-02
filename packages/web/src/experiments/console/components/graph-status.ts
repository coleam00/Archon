import type { GraphStep, WorkflowNodeKind, WorkflowNodeStatus } from '../primitives/workflow-graph';

/** How a step or a box looks: its engine state, or that the paused run waits there. */
export type NodeLook = WorkflowNodeStatus | 'waiting';

export function lookOf({ waiting, status }: Pick<GraphStep, 'waiting' | 'status'>): NodeLook {
  return waiting ? 'waiting' : status;
}

/* Look → color (design v3 .gnode tints; CSS var refs so themes can retune). */
export function statusFill(s: NodeLook): string {
  switch (s) {
    case 'running':
      return 'color-mix(in oklch, var(--running), transparent 90%)';
    case 'waiting':
      return 'color-mix(in oklch, var(--warning), transparent 90%)';
    case 'completed':
      return 'color-mix(in oklch, var(--success), transparent 95%)';
    case 'failed':
      return 'color-mix(in oklch, var(--error), transparent 92%)';
    case 'skipped':
      return 'var(--surface-elevated)';
    case 'pending':
      return 'var(--surface-elevated)';
  }
}

export function statusBorder(s: NodeLook): string {
  switch (s) {
    case 'running':
      return 'color-mix(in oklch, var(--running), transparent 40%)';
    case 'waiting':
      return 'color-mix(in oklch, var(--warning), transparent 40%)';
    case 'completed':
      return 'color-mix(in oklch, var(--success), transparent 60%)';
    case 'failed':
      return 'color-mix(in oklch, var(--error), transparent 45%)';
    case 'skipped':
      return 'var(--border-bright)';
    case 'pending':
      return 'var(--border-bright)';
  }
}

/* Glyph/icon color per status (design: green check-tone icon, rose on failed). */
export function statusGlyphClass(s: NodeLook): string {
  switch (s) {
    case 'running':
      return 'text-[color:var(--running)]';
    case 'waiting':
      return 'text-warning';
    case 'completed':
      return 'text-success';
    case 'failed':
      return 'text-error';
    case 'skipped':
      return 'text-text-tertiary';
    case 'pending':
      return 'text-text-tertiary';
  }
}

/** One glyph per kind; a kind the server adds and this map lacks fails the type check. */
export const KIND_GLYPH = {
  loop: '↻',
  loop_group: '⟲',
  approval: '◈',
  wait: '◷',
  cancel: '⊘',
  bash: '$',
  command: '/',
  script: '⧉',
  prompt: '·',
  workflow: '↳',
  compose_fan_out: '⋔',
} satisfies Record<WorkflowNodeKind, string>;

/**
 * The word an author writes for a kind: a `loop_group` is a `loop:` in the YAML. A copy of the
 * engine's `authoredNodeWord`, which the web bundle cannot import;
 * `scripts/node-word-parity.test.ts` keeps the two equal.
 */
export const kindWord = (kind: WorkflowNodeKind): string => (kind === 'loop_group' ? 'loop' : kind);
