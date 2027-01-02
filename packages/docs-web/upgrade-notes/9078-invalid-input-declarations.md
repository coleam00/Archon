## `inputs:` declarations that Archon cannot honour (issue 9078)

**What breaks.** A workflow with one of these declarations no longer loads. Before, Archon
dropped the declaration, and a run could start without a value marked as required.

- A name that does not start with a letter or `_`, or has anything but letters, digits, `_`
  and `-` after it, such as `my.areas`. The name `__proto__` is refused too,
  here and in `with:` and `fan_out.as`.
- A key with a value that does not fit, such as `required: "yes"`.
- `required: true` together with a `default`, including `default: null`.
- An `inputs:` that is not a mapping, such as `inputs: [areas]`.

A workflow that includes the refused one does not load either. A `workflow:` node that calls
it fails when the run reaches the node.

An empty `inputs:` still means no inputs, and an unknown key inside a declaration is still a
warning.

A name with nothing after it, such as `areas:`, now declares an optional input. Archon 0.21
dropped it. When a workflow declared its inputs only in this way, a start could pass any name.
Now a start that passes a name the workflow does not declare is refused.

Runs that have already started can still be resumed. In such a workflow there are two rare
exceptions: two names that give the same variable, such as `foo-bar:` and `foo_bar:`, and a step
that reads an input that is not declared and was not given. Only when the resume is refused,
correct the file and start the run again.

**What to do.** Run `archon validate workflows` and correct the input it names.
