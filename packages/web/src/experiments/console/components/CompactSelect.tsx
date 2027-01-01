import type { ComponentProps, ReactElement } from 'react';

// Styled with brand tokens: mirrors AssistantConfigPanel's SelectShell/SELECT_CLASS, tuned for
// a toolbar's row height.
const SELECT_CLASS =
  'max-w-45 cursor-pointer appearance-none truncate rounded-md border border-border bg-surface-elevated py-0.75 pl-2.5 pr-7 font-mono text-console-12 font-medium text-text-primary transition-all focus:border-accent-bright/50 focus:outline-none focus:shadow-[0_0_0_3px_color-mix(in_oklch,var(--brand-magenta),transparent_92%)]';

/** A compact native select, for a toolbar row or a graph box's header. */
export function CompactSelect(props: Omit<ComponentProps<'select'>, 'className'>): ReactElement {
  return (
    <span className="relative inline-flex items-center">
      <select {...props} className={SELECT_CLASS} />
      <span aria-hidden className="pointer-events-none absolute right-2.25 flex text-text-tertiary">
        <svg
          width="12"
          height="12"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.8"
          strokeLinecap="round"
          strokeLinejoin="round"
        >
          <path d="M6 9l6 6 6-6" />
        </svg>
      </span>
    </span>
  );
}
