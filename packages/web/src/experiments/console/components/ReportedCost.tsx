import type { ReactElement } from 'react';
import type { Run, RunCost } from '../primitives/run';
import { formatCost, formatExactTokens, formatTokens } from '../lib/format';

const WORDING: Record<
  RunCost['certainty'],
  { caveat: string; title: (figure: 'cost' | 'tokens') => string }
> = {
  complete: { caveat: '', title: figure => `Reported agent ${figure}` },
  may_be_partial: {
    caveat: ' (may be partial)',
    title: figure => `Reported agent ${figure}; may be partial`,
  },
  not_final: {
    caveat: ' (not final)',
    title: figure =>
      `Agent ${figure} recorded so far; the run has not ended, and a step may be missing`,
  },
};

/** A run's cost and how sure it is, worded the same wherever a run is shown. Nothing when null. */
export function ReportedCost({
  cost,
  className,
}: {
  cost: Run['cost'];
  className?: string;
}): ReactElement | null {
  if (cost === null) return null;
  if (cost === 'not_reported') return <span className={className}>Cost not reported</span>;
  const { caveat, title } = WORDING[cost.certainty];
  return (
    <span className={className} title={title('cost')}>
      {`Reported cost ${formatCost(cost.usd)}${caveat}`}
    </span>
  );
}

/** A run's total tokens, on the same terms as its cost; the title has the exact counts. */
export function ReportedTokens({
  tokens,
  className,
}: {
  tokens: Run['tokens'];
  className?: string;
}): ReactElement | null {
  if (tokens === null) return null;
  if (tokens === 'not_reported')
    return <span className={className}>Total tokens not reported</span>;
  const { caveat, title } = WORDING[tokens.certainty];
  return (
    <span className={className} title={`${title('tokens')}: ${formatExactTokens(tokens)}`}>
      {`Total tokens ${formatTokens(tokens)}${caveat}`}
    </span>
  );
}
