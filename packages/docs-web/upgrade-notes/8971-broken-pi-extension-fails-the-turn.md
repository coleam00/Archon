## A Pi extension that cannot load fails the turn (issue 8971)

**What breaks.** Before, Archon skipped a Pi extension that could not load and
said nothing. Now every Pi turn that loads it fails, in chat and in runs, with
`Pi extension load failed.`, how to run without extensions, and the path and
reason of each such extension. Chat cuts a long list short; a run's output shows
all of it.

An extension cannot load when its file throws, does not parse, misses a
dependency, or exports no extension function. A helper file placed directly in
the `extensions` folder is in the last group.

An extension that loads but registers an invalid model provider does not fail the
turn. Neither do two extensions with the same tool or flag name.

**What to do.** Fix the extension or remove it. Move a helper file out of the
folder Pi scans. To run without any extension, set
`assistants.pi.enableExtensions: false` in `~/.archon/config.yaml`, or
`enableExtensions: false` in the `pi:` block of one node.

See [Extensions](/getting-started/pi/#extensions).
