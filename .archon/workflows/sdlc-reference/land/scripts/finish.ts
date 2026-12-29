// Ends the land stage. The judge decides, this acts: it merges only what the gate found
// ready, pinned to the commit the gate read, and turns every other ending into the stage's
// result. A judge that says `merge` on a blocked change fails the run instead of merging.
import { emit, forge, input, refuse } from 'archon:script';

const gate = JSON.parse(input('gate'));
// Empty when the gate left nothing to judge and the judge was skipped.
const judge = JSON.parse(input('judge') || 'null');
const { pull_request, head, ref } = gate;
// The next gate reads `problems` back, to know what an answer to this run's ask was about.
const problems = [...gate.problems, ...gate.accepted];
const nothing = { pull_request, head, problems, report: '', asks: [], waits: [] };

if (gate.state === 'merged') {
  emit({ ...nothing, outcome: 'merged', summary: `${pull_request} is already merged.` });
} else if (gate.state === 'waiting') {
  emit({
    ...nothing,
    outcome: 'waiting',
    summary: `The checks of ${pull_request} at ${head} have not finished.`,
    // The run ends here and holds nothing. The binding `land-after-checks` starts this stage
    // again when the checks at exactly this commit settle.
    waits: [
      {
        event: 'checks',
        about: head,
        subject: { kind: 'pr', number: ref.number },
        within_minutes: 90,
      },
    ],
  });
} else if (judge.outcome !== 'merge') {
  const { outcome, summary, report, asks } = judge;
  emit({ ...nothing, outcome, summary, report, asks });
} else if (gate.state !== 'ready') {
  refuse(`Not merged. The gate is ${gate.state}: ${gate.problems.join(' ')}`);
} else {
  // The forge refuses the merge when the pull request moved since the gate read it.
  forge('pr.merge', { ref, method: judge.method, conditions: { head } });
  emit({ ...nothing, outcome: 'merged', summary: judge.summary, report: judge.report });
}
