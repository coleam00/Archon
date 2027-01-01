## Which Codex Archon starts, and `.cmd` files (issue 3048)

**What breaks.** An installed Archon now looks for the Codex from OpenAI's installer before the one from npm. If you have both, it starts OpenAI's. On Windows, Archon no longer picks up npm's `codex.cmd`. A `CODEX_BIN_PATH`, `CLAUDE_BIN_PATH`, `codexBinaryPath` or `claudeBinaryPath` that ends in `.cmd` or `.bat` is refused, also in a source install.

**What to do.** Run `archon doctor` to see which Codex Archon found. On Windows, install Codex with `powershell -ExecutionPolicy ByPass -c "irm https://chatgpt.com/codex/install.ps1 | iex"`, and remove or change a setting that names a `.cmd` or `.bat` file. To keep another Codex, [pin it](/getting-started/agents/#codex) with `CODEX_BIN_PATH`.
