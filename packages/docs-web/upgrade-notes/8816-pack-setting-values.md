## Values for a pack setting are checked wherever they come from (issue 8816)

**What breaks.** A value that does not fit the type of a [pack setting](/guides/workflow-packs/#settings) is now refused in two more places: a workflow's own `default:`, and a name that is both a workflow's input and a setting of its pack. `archon validate workflows` reports an error and a start is refused for:

- a number or another value that is not text in `with:`, on `include:` and `workflow:`, such as `with: { max_usd: 5 }`. On `workflow:`, it is the child's start that is refused, so the step fails. Only a `bool` setting still takes `true` or `false` without quotes;
- a default outside the allowed values, `strict: { default: "yes" }`, a list written as a YAML list, and `default: null`.

For a name that is both, a start is also refused for a JSON or YAML number from a rule, an event or the API. A restart that takes such a number over from an old run is refused as well.

A value that only the run knows, such as `with: { tracker: $plan.output }`, now fails the step when it is wrong, also when it is a number from a structured output. An `include:` whose setting has no value when it runs now fails too when only prompts read it.

A name that is both carries the text `"true"` or `"false"` where it carried a boolean.

Runs accepted before the update go on as they were, also when they are resumed: these checks do not apply to them. A restart is a new run and is checked.

**What to do.** Run `archon validate workflows` and fix what it names. Quote numbers: `with: { max_usd: "5" }`. Write a list as comma-separated text, and remove a `default: null`. In a rule or an API call, send text. For a refused restart, give the value again with `--input <name>=<value>`. For a number from a step's structured output, which `validate` does not report, declare the field `type: string` in that step's `output_format`, so the step returns text.
