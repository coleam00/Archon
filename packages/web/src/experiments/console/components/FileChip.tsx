import type { ReactElement, ReactNode } from 'react';
import { formatBytes } from '../primitives/file';

interface FileChipProps {
  name: string;
  size: number;
  /** Controls after the size, such as the composer's Remove button. */
  children?: ReactNode;
}

/** An attached file's name and size: pending in the composer, or sent with a message. */
export function FileChip({ name, size, children }: FileChipProps): ReactElement {
  return (
    <span
      className="flex items-center gap-1.5 rounded-md border bg-[color:var(--surface-elevated)] py-1 pl-2.25 pr-1.25 text-console-12"
      style={{ borderColor: 'var(--border-bright)' }}
    >
      <span className="max-w-45 truncate text-text-primary" title={name}>
        {name}
      </span>
      <span className="font-mono text-console-10 text-text-tertiary">{formatBytes(size)}</span>
      {children}
    </span>
  );
}
