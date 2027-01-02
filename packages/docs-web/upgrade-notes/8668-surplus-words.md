## A word that a command does not read is refused (issue 8668)

**What breaks.** A call with a word too many now exits 1 and does nothing. Before, many
commands ignored the word. `archon doctor <dir>` checked the current directory, and
`archon trigger check <file>` passed without reading the file.

`archon state` refused a second word before, as JSON on stdout with a `code`. It now refuses
it as other commands do: on stderr, or with `--json` as `{ "ok": false, "error": "..." }`.

**What to do.** Remove the word, or use the flag that carries it: `archon doctor --cwd <dir>`,
`archon update --ref <ref>`.
