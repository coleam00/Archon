## Trigger rules that pass on an input the workflow does not declare (issue 8855)

**What breaks.** A `runFailed` or `asksSettled` rule can read an input of the run
that caused the start, such as `"inputs": { "issue": { "input": "issue" } }`. When
that run's workflow does not declare the input, or the name has a typing mistake,
the start is now refused and attention lists it. Before, the stage could run
without the value and report success. `runEnded` rules already worked this way.

**What to do.** Run `archon trigger check`. For each rule it names, correct the
name, or declare the input under `inputs:` in the workflow the rule reads it from.
