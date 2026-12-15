import type { ReactElement, ReactNode } from 'react';

/**
 * Shared card shell for the console settings panels (Assistant, System, …). While `saving`, its
 * controls are disabled: a save writes the draft it started from and then loads the stored values
 * again, so an edit made while it runs would be lost.
 */
export function SettingsSection({
  title,
  saving = false,
  children,
}: {
  title: string;
  saving?: boolean;
  children: ReactNode;
}): ReactElement {
  return (
    <section className="rounded-console-16 border border-border bg-surface px-6 py-5.5">
      <h2 className="mb-4.5 text-base font-extrabold tracking-console-tight text-text-primary">
        {title}
      </h2>
      <fieldset disabled={saving} className="min-w-0">
        {children}
      </fieldset>
    </section>
  );
}
