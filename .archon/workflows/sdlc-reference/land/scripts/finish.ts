// Ends the land stage. The gate read the facts, the judge weighed them, and this acts: it merges
// at the commit the gate read, or turns the ending into the stage's result.
import { emit, forge, input, refuse } from 'archon:script';
import { next } from '../../.shared/gate.ts';

const gate = JSON.parse(input('gate'));
// Empty when the gate left nothing to judge and the judge was skipped.
const judge = JSON.parse(input('judge') || 'null');
const { pull_request, head, ref } = gate;
// The next gate reads `problems` back, to know what an answer to this run's ask was about.
const problems = [...gate.problems, ...gate.accepted];
const result = { pull_request, head, problems, report: '', asks: [], waits: [] };

const outcome = next(gate.state, judge?.outcome ?? null);
switch (outcome) {
  case 'merged':
    emit({ ...result, outcome, summary: `${pull_request} is already merged.` });
    break;
  case 'waiting': {
    // The run ends here and holds nothing. The binding `land-after-checks` starts this stage
    // again when the checks at exactly this commit settle.
    const subject = { kind: 'pr', number: ref.number };
    const waits = [{ event: 'checks', about: head, subject, within_minutes: 90 }];
    const summary = `The checks of ${pull_request} at ${head} have not finished.`;
    emit({ ...result, outcome, summary, waits });
    break;
  }
  case 'merge':
    // The forge refuses the merge when the pull request moved since the gate read it.
    forge('pr.merge', { ref, method: judge.method, conditions: { head } });
    emit({ ...result, outcome: 'merged', summary: judge.summary, report: judge.report });
    break;
  case 'refuse':
    refuse(`Not merged. The gate is ${gate.state}: ${gate.problems.join(' ')}`);
    break;
  default: {
    const { summary, report, asks } = judge;
    emit({ ...result, outcome, summary, report, asks });
  }
}
