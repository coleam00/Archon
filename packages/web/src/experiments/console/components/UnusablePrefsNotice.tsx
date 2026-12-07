import { type ReactElement } from 'react';
import type { SettingsScope, UserAiPrefProblem, UserAiPrefs } from '../skills';
import type { UserScopeStatus } from './ScopeToggle';

const BUTTON_CLASS =
  'rounded border border-border px-2.5 py-1 text-console-11 text-text-secondary transition-colors hover:border-border-bright hover:text-text-primary disabled:opacity-40';

function removeLabel({ part, name }: UserAiPrefProblem): string {
  if (part === 'default') return 'Remove your default';
  return name === undefined ? `Remove invalid ${part}` : `Remove ${name}`;
}

/** Each stored "Just me" preference of one panel that cannot be used, in the server's words. */
export function UnusablePrefsNotice({
  part,
  status,
  prefs,
  scope,
  disabled,
  onEdit,
  onRemove,
}: {
  part: UserAiPrefProblem['part'];
  status: UserScopeStatus;
  prefs: UserAiPrefs | undefined;
  /** The scope whose rows the panel shows. */
  scope: SettingsScope;
  disabled: boolean;
  /** Shows the "Just me" rows, to set one again. */
  onEdit?: () => void;
  onRemove: (problem: UserAiPrefProblem) => void;
}): ReactElement | null {
  if (status.kind !== 'available') return null;
  const problems = prefs?.problems?.filter(p => p.part === part) ?? [];
  if (problems.length === 0) return null;
  return (
    <div role="status" className="mb-4 rounded-lg border border-warning/30 bg-warning/[0.06] p-3">
      <ul className="flex flex-col gap-2.5">
        {problems.map(problem => (
          <li key={problem.name ?? ''} className="flex flex-wrap items-center gap-2">
            <span className="font-mono text-console-10 font-bold uppercase tracking-wider text-text-tertiary">
              just me
            </span>
            <span className="min-w-50 flex-1 text-console-12 text-warning">{problem.problem}</span>
            {scope === 'install' && onEdit ? (
              <button type="button" onClick={onEdit} disabled={disabled} className={BUTTON_CLASS}>
                Set again
              </button>
            ) : null}
            <button
              type="button"
              onClick={() => {
                onRemove(problem);
              }}
              disabled={disabled}
              className={BUTTON_CLASS}
            >
              {removeLabel(problem)}
            </button>
          </li>
        ))}
      </ul>
    </div>
  );
}
